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
# DNS: proxy nằm trên hai mạng, /etc/resolv.conf của nó chỉ tới aardvark-dns
# của mạng --internal, mà mạng internal không hỏi DNS ra ngoài → mọi tên đều
# "noresolve" (máy Rogg 2026-12-19, log: noresolve pypi.org). Nên proxy tự hỏi
# DNS (UDP cổng 53, bản tối giản bên dưới) tới máy chủ DNS thật của máy chủ
# (biến SAMHIE_DNS, script assistant đọc từ /run/systemd/resolve/resolv.conf);
# không có hoặc không trả lời thì mới thử bộ phân giải của hệ thống.
#
# Chỉ thư viện chuẩn. Kiểm bằng `python3 -I tools/test-sbot-sandbox-proxy.py`.
import asyncio
import ipaddress
import os
import random
import socket
import struct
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


def parse_dns(text):
    out = []
    for word in text.split():
        try:
            out.append(str(ipaddress.ip_address(word)))
        except ValueError:
            pass
    return out


DNS_SERVERS = parse_dns(os.environ.get("SAMHIE_DNS", ""))
DNS_PORT = 53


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


def dns_query(server, host, qtype, timeout=3):
    """Hỏi một máy chủ DNS (UDP) bản ghi A (1) hoặc AAAA (28) của host.
    Trả về danh sách địa chỉ; lỗi hay trả lời lạ → []."""
    qid = random.getrandbits(16)
    try:
        labels = host.encode("idna").split(b".")
    except UnicodeError:
        return []
    if any(not l or len(l) > 63 for l in labels):
        return []
    q = (struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0)
         + b"".join(bytes([len(l)]) + l for l in labels) + b"\0" + struct.pack(">HH", qtype, 1))
    family = socket.AF_INET6 if ":" in server else socket.AF_INET
    try:
        with socket.socket(family, socket.SOCK_DGRAM) as s:
            s.settimeout(timeout)
            s.connect((server, DNS_PORT))
            s.send(q)
            data = s.recv(4096)
    except OSError:
        return []
    try:
        rid, flags, qd, an, _, _ = struct.unpack(">HHHHHH", data[:12])
        if rid != qid or not flags & 0x8000 or flags & 0x000F:
            return []

        def skip_name(off):
            while True:
                n = data[off]
                if n == 0:
                    return off + 1
                if n & 0xC0 == 0xC0:
                    return off + 2
                off += n + 1
        off = 12
        for _ in range(qd):
            off = skip_name(off) + 4
        out = []
        for _ in range(an):
            off = skip_name(off)
            typ, cls, _, rdlen = struct.unpack(">HHIH", data[off:off + 10])
            off += 10
            rd = data[off:off + rdlen]
            off += rdlen
            if cls == 1 and typ == 1 and rdlen == 4:
                out.append(socket.inet_ntop(socket.AF_INET, rd))
            elif cls == 1 and typ == 28 and rdlen == 16:
                out.append(socket.inet_ntop(socket.AF_INET6, rd))
        return out
    except (IndexError, struct.error):
        return []


async def resolve(host, port):
    loop = asyncio.get_running_loop()
    for server in DNS_SERVERS:
        ips = []
        for qtype in (1, 28):  # IPv4 trước
            ips += await loop.run_in_executor(None, dns_query, server, host, qtype)
        if ips:
            return ips
    infos = await asyncio.wait_for(loop.getaddrinfo(host, port, type=socket.SOCK_STREAM), 5)
    # IPv4 trước: mạng podman rootless thường không có đường IPv6 ra ngoài.
    return sorted({i[4][0] for i in infos}, key=lambda ip: ":" in ip)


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
        errors = []
        for ip in ips[:6]:
            try:
                up = await asyncio.wait_for(asyncio.open_connection(ip, 443), 6)
                break
            except (OSError, asyncio.TimeoutError) as e:
                errors.append(f"{ip}: {type(e).__name__}")
        if up is None:
            log("unreachable", host, "; ".join(errors))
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
    log("listening", LISTEN, PORT, "allow:", " ".join(ALLOW) or "(nothing)",
        "dns:", " ".join(DNS_SERVERS) or "(system)")
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
