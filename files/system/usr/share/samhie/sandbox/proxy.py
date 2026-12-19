#!/usr/bin/env python3
# Cổng lọc mạng cho hộp cát của S-bot (2026-12-19, Rogg chọn "hộp cát chỉ
# ra mạng qua cổng lọc"). Chạy trong container samhie-sandbox-proxy, nối với
# hai mạng: mạng nội bộ samhie-sandbox (hộp cát chỉ có mạng này, không có
# đường ra ngoài) và mạng podman thường. Hộp cát chỉ ra được Internet qua đây.
#
# Chỉ nhận CONNECT tới cổng 443 (HTTPS) của tên miền trong danh sách được
# phép (biến môi trường SAMHIE_ALLOW, các tên cách nhau bằng khoảng trắng;
# "github.com" cho cả github.com và mọi tên con *.github.com). Danh sách đặt
# NGOÀI model: ~/.config/samhie/sandbox-allowed-domains, script assistant
# đọc và tạo lại container này khi danh sách đổi.
#
# Chặn thêm:
#  - địa chỉ IP trần (vd CONNECT 1.2.3.4:443) — chỉ tên miền;
#  - tên miền được phép nhưng phân giải ra địa chỉ không công khai
#    (127.0.0.1, 10.x, 192.168.x, fe80::…): không cho hộp cát vòng về máy
#    chủ model (127.0.0.1:8083) hay mạng nhà bằng tên miền giả;
#  - HTTP thường (không mã hoá) và mọi phương thức khác CONNECT.
# Mỗi quyết định ghi một dòng ra stdout (podman logs samhie-sandbox-proxy).
#
# Chỉ thư viện chuẩn. Kiểm bằng `python3 -I tools/test-sbot-sandbox-proxy.py`.
import asyncio
import ipaddress
import os
import socket
import sys

PORT = int(os.environ.get("SAMHIE_PROXY_PORT", "3128"))
LISTEN = os.environ.get("SAMHIE_PROXY_LISTEN", "0.0.0.0")
MAX_CONNECTIONS = 64
HEADER_TIMEOUT = 30
CONNECT_TIMEOUT = 15
IDLE_TIMEOUT = 300


def parse_allow(text):
    out = []
    for word in text.split():
        d = word.strip().lower().strip(".")
        if d and all(c.isascii() and (c.isalnum() or c in ".-") for c in d) and "." in d:
            out.append(d)
    return out


ALLOW = parse_allow(os.environ.get("SAMHIE_ALLOW", ""))


def allowed(host, allow=None):
    allow = ALLOW if allow is None else allow
    host = host.lower().rstrip(".")
    if not host or len(host) > 253:
        return False
    try:
        ipaddress.ip_address(host.strip("[]"))
        return False  # IP trần: không bao giờ
    except ValueError:
        pass
    return any(host == d or host.endswith("." + d) for d in allow)


def public(ip):
    a = ipaddress.ip_address(ip.split("%")[0])
    if isinstance(a, ipaddress.IPv6Address) and a.ipv4_mapped:
        a = a.ipv4_mapped
    return a.is_global and not a.is_multicast


async def resolve(host, port):
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [i[4][0] for i in infos]


def log(*parts):
    print(*parts, flush=True)


async def reply(writer, code, text):
    body = (text + "\n").encode()
    writer.write(f"HTTP/1.1 {code}\r\nContent-Type: text/plain\r\nContent-Length: {len(body)}\r\n"
                 f"Connection: close\r\n\r\n".encode() + body)
    try:
        await writer.drain()
    finally:
        writer.close()


async def pipe(reader, writer):
    try:
        while True:
            data = await asyncio.wait_for(reader.read(65536), IDLE_TIMEOUT)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (asyncio.TimeoutError, ConnectionError, OSError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


SLOTS = None


async def handle(reader, writer):
    if SLOTS.locked():
        await reply(writer, "503 Busy", "Too many connections from the sandbox.")
        return
    async with SLOTS:
        try:
            line = await asyncio.wait_for(reader.readline(), HEADER_TIMEOUT)
            for _ in range(100):  # bỏ qua các dòng header
                h = await asyncio.wait_for(reader.readline(), HEADER_TIMEOUT)
                if h in (b"\r\n", b"\n", b""):
                    break
        except (asyncio.TimeoutError, ValueError, ConnectionError):
            writer.close()
            return
        parts = line.decode("latin-1").split()
        if len(parts) != 3:
            await reply(writer, "400 Bad Request", "Bad request.")
            return
        method, target = parts[0].upper(), parts[1]
        if method != "CONNECT":
            log("block", method, target[:200])
            await reply(writer, "403 Forbidden",
                        "Blocked by the Samhie sandbox: only HTTPS to allowed sites goes out.")
            return
        host, _, port = target.rpartition(":")
        host = host.strip("[]")
        if port != "443" or not allowed(host):
            log("block", target[:200])
            await reply(writer, "403 Forbidden",
                        f"Blocked by the Samhie sandbox: {host[:100]} is not in the allowed list "
                        "(the user can edit ~/.config/samhie/sandbox-allowed-domains).")
            return
        try:
            ips = await asyncio.wait_for(resolve(host, 443), CONNECT_TIMEOUT)
        except (OSError, asyncio.TimeoutError):
            log("noresolve", host)
            await reply(writer, "502 Bad Gateway", f"Could not resolve {host}.")
            return
        if not ips or not all(public(ip) for ip in ips):
            log("block-private", host, ips[:4])
            await reply(writer, "403 Forbidden",
                        f"Blocked by the Samhie sandbox: {host} points to a private address.")
            return
        up = None
        for ip in ips:
            try:
                up = await asyncio.wait_for(asyncio.open_connection(ip, 443), CONNECT_TIMEOUT)
                break
            except (OSError, asyncio.TimeoutError):
                continue
        if up is None:
            log("unreachable", host)
            await reply(writer, "502 Bad Gateway", f"Could not connect to {host}.")
            return
        log("allow", host)
        writer.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
        await writer.drain()
        await asyncio.gather(pipe(reader, up[1]), pipe(up[0], writer))


async def main():
    global SLOTS
    SLOTS = asyncio.Semaphore(MAX_CONNECTIONS)
    server = await asyncio.start_server(handle, LISTEN, PORT, limit=8192)
    log("listening", LISTEN, PORT, "allow:", " ".join(ALLOW) or "(nothing)")
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
