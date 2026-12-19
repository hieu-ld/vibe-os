#!/usr/bin/env python3
# Kiểm tra hộp cát của S-bot mà không cần podman (2026-12-19):
#   [1-3] cổng lọc usr/share/samhie/sandbox/proxy.py: danh sách được phép,
#         chặn địa chỉ riêng, và chạy thật một proxy trên 127.0.0.1 với
#         "máy chủ ngoài" giả (cần quyền mở cổng 443: chạy bằng root hoặc
#         bỏ qua phần [3]);
#   [4]   `assistant tool run_in_sandbox` / `assistant sandbox …` với một
#         podman GIẢ ghi lại đối số: lệnh của model đi nguyên vẹn vào hộp
#         cát, không chạy trên máy thật, container không gắn file nào.
# Không kiểm được ở đây: podman/netavark thật, SELinux, giới hạn RAM/CPU —
# thử trên máy thật.
#
#     python3 -I tools/test-sbot-sandbox.py
import asyncio
import importlib.util
import json
import os
import socket
import struct
import subprocess
import threading
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("proxy", REPO / "files/system/usr/share/samhie/sandbox/proxy.py")
P = importlib.util.module_from_spec(spec)
spec.loader.exec_module(P)

failed = 0


def check(name, ok, detail=""):
    global failed
    failed += not ok
    print(f"  {'OK  ' if ok else 'SAI '} {name}{'' if ok or not detail else f'  ({detail})'}")


print("\n[1] Danh sách được phép")
allow = P.parse_allow("github.com  PyPI.org. # chú-thích 1.2.3.4x bad_name;x flathub.org")
check("đọc danh sách", allow[:2] == ["github.com", "pypi.org"] and "flathub.org" in allow, allow)
check("tên chính", P.allowed("github.com", allow))
check("tên con", P.allowed("codeload.github.com", allow) and P.allowed("API.GitHub.com.", allow))
check("tên giả đuôi", not P.allowed("evilgithub.com", allow) and not P.allowed("github.com.evil.org", allow))
check("IP trần bị chặn", not P.allowed("140.82.112.3", allow + ["140.82.112.3"]) and not P.allowed("[::1]", allow))
check("tên rỗng", not P.allowed("", allow) and not P.allowed(".", allow))

print("\n[2] Chặn địa chỉ không công khai")
for ip in ["127.0.0.1", "10.1.2.3", "192.168.1.5", "172.16.0.1", "169.254.1.1", "::1", "fe80::1",
           "::ffff:127.0.0.1", "0.0.0.0", "100.64.0.1", "224.0.0.1"]:
    check(f"{ip} bị chặn", not P.public(ip))
check("8.8.8.8 được", P.public("8.8.8.8") and P.public("2606:4700::1111"))


print("\n[2b] Tự hỏi DNS (máy chủ DNS giả trên 127.0.0.1)")


def fake_dns(answers, rcode=0, wrong_id=False):
    # Máy chủ DNS giả: trả các bản ghi A/AAAA trong answers (tên nén 0xC00C).
    srv = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    srv.bind(("127.0.0.1", 0))

    def serve():
        for _ in range(2):
            try:
                srv.settimeout(5)
                q, addr = srv.recvfrom(512)
            except OSError:
                return
            qid, = struct.unpack(">H", q[:2])
            qtype, = struct.unpack(">H", q[-4:-2])
            rr = [a for a in answers if (":" in a) == (qtype == 28)]
            body = q[12:]
            for a in rr:
                fam, t = (socket.AF_INET6, 28) if ":" in a else (socket.AF_INET, 1)
                data = socket.inet_pton(fam, a)
                body += struct.pack(">HHHIH", 0xC00C, t, 1, 60, len(data)) + data
            hdr = struct.pack(">HHHHHH", qid ^ (1 if wrong_id else 0), 0x8180 | rcode, 1, len(rr), 0, 0)
            srv.sendto(hdr + body, addr)
        srv.close()
    threading.Thread(target=serve, daemon=True).start()
    return srv.getsockname()[1]


P.DNS_PORT = fake_dns(["151.101.0.223", "2a04:4e42::223"])
check("hỏi A", P.dns_query("127.0.0.1", "pypi.org", 1) == ["151.101.0.223"])
check("hỏi AAAA", P.dns_query("127.0.0.1", "pypi.org", 28) == ["2a04:4e42::223"])
P.DNS_PORT = fake_dns(["1.2.3.4"], rcode=3)
check("NXDOMAIN → rỗng", P.dns_query("127.0.0.1", "nope.test", 1) == [])
P.DNS_PORT = fake_dns(["1.2.3.4"], wrong_id=True)
check("sai mã hỏi → rỗng", P.dns_query("127.0.0.1", "pypi.org", 1) == [])
check("tên hỏng → rỗng", P.dns_query("127.0.0.1", "a..b", 1) == [])
P.DNS_PORT = fake_dns(["151.101.0.223"])
P.DNS_SERVERS = ["127.0.0.1"]
check("resolve dùng SAMHIE_DNS trước", asyncio.run(P.resolve("pypi.org", 443)) == ["151.101.0.223"])
P.DNS_SERVERS = []
check("đọc SAMHIE_DNS", P.parse_dns("192.168.1.1 rác 2001:4860:4860::8888") == ["192.168.1.1", "2001:4860:4860::8888"])

print("\n[3] Proxy chạy thật trên 127.0.0.1")


async def e2e():
    # "Máy chủ ngoài" giả ở 127.0.0.1:443, trả lại chữ nhận được.
    async def echo(r, w):
        data = await r.read(100)
        w.write(b"echo:" + data)
        await w.drain()
        w.close()
    try:
        up = await asyncio.start_server(echo, "127.0.0.1", 443)
    except PermissionError:
        print("  (bỏ qua: cần quyền mở cổng 443)")
        return
    P.ALLOW = ["allowed.test"]
    names = {"allowed.test": ["127.0.0.1"], "private.allowed.test": ["127.0.0.1"]}

    async def fake_resolve(host, port):
        return names[host]
    P.resolve = fake_resolve
    real_public = P.public
    P.public = lambda ip: host_public.get(ip, real_public(ip))
    host_public = {}
    P.SLOTS = asyncio.Semaphore(P.MAX_CONNECTIONS)
    srv = await asyncio.start_server(P.handle, "127.0.0.1", 0)
    port = srv.sockets[0].getsockname()[1]

    async def ask(req, payload=b""):
        r, w = await asyncio.open_connection("127.0.0.1", port)
        w.write(req)
        await w.drain()
        head = await r.readline()
        if head.startswith(b"HTTP/1.1 200") and payload:
            await r.readline()
            w.write(payload)
            await w.drain()
            body = await r.read(100)
        else:
            body = await r.read(400)
        w.close()
        return head.decode().strip(), body.decode(errors="replace")

    # Tên được phép nhưng ra 127.0.0.1 → chặn (vòng về máy chủ model).
    h, b = await ask(b"CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n")
    check("tên được phép nhưng ra địa chỉ riêng → chặn", h.startswith("HTTP/1.1 403") and "private" in b, h)
    # Coi 127.0.0.1 là công khai để thử đường đi thật.
    host_public["127.0.0.1"] = True
    h, b = await ask(b"CONNECT allowed.test:443 HTTP/1.1\r\n\r\n", b"hello")
    check("CONNECT tên được phép → nối được", h.startswith("HTTP/1.1 200") and b == "echo:hello", (h, b))
    h, b = await ask(b"CONNECT other.test:443 HTTP/1.1\r\n\r\n")
    check("tên ngoài danh sách → 403", h.startswith("HTTP/1.1 403") and "not in the allowed list" in b, h)
    h, b = await ask(b"CONNECT allowed.test:22 HTTP/1.1\r\n\r\n")
    check("cổng khác 443 → 403", h.startswith("HTTP/1.1 403"), h)
    h, b = await ask(b"GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\n\r\n")
    check("HTTP thường → 403", h.startswith("HTTP/1.1 403") and "only HTTPS" in b, h)
    h, b = await ask(b"CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n")
    check("IP trần → 403", h.startswith("HTTP/1.1 403"), h)
    h, b = await ask(b"garbage\r\n\r\n")
    check("yêu cầu hỏng → 400", h.startswith("HTTP/1.1 400"), h)
    srv.close()
    up.close()

asyncio.run(e2e())


print("\n[4] Script assistant với podman giả")
helper = REPO / "files/system/usr/libexec/samhie/assistant"
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    (tmp / "bin").mkdir()
    log = tmp / "podman.log"
    state = tmp / "podman-state"
    # podman giả: ghi đối số (JSON một dòng), "exec" in lại lệnh bash nhận được.
    (tmp / "bin/podman").write_text(f"""#!/usr/bin/env python3
import json, os, sys
a = sys.argv[1:]
open({str(log)!r}, "a").write(json.dumps(a) + "\\n")
st = {str(state)!r}
have = set(open(st).read().split()) if os.path.exists(st) else set()
def add(x):
    have.add(x); open(st, "w").write(" ".join(have))
if a[:2] == ["image", "exists"]: sys.exit(0 if "image" in have else 1)
if a[0] == "build": add("image"); sys.exit(0)
if a[:2] == ["network", "exists"]: sys.exit(0 if "net" in have else 1)
if a[:2] == ["network", "create"]: add("net"); sys.exit(0)
if a[0] == "inspect":
    name = a[-1]
    if name + ".label" in have and "Labels" in a[2]:
        print(open(st + "." + name).read())
    elif name in have and "Running" in a[2]:
        print("true")
    sys.exit(0 if name in have else 1)
if a[0] == "run":
    name = a[a.index("--name") + 1]
    label = [x for x in a if x.startswith("samhie.sandbox=")][0].split("=", 1)[1]
    add(name); add(name + ".label"); open(st + "." + name, "w").write(label); sys.exit(0)
if a[0] == "rm": sys.exit(0)
if a[0] == "exec":
    print("ran:", json.dumps(a[a.index("bash"):])); sys.exit(3)
sys.exit(0)
""")
    (tmp / "bin/podman").chmod(0o755)
    env = dict(os.environ, HOME=str(tmp / "home"), PATH=f"{tmp / 'bin'}:{os.environ['PATH']}",
               SAMHIE_SANDBOX_DIR=str(REPO / "files/system/usr/share/samhie/sandbox"))
    env.pop("XDG_STATE_HOME", None)
    env.pop("XDG_CONFIG_HOME", None)
    canary = tmp / "HOST-CANARY"
    cmd = f"echo \"$HOME\" 'quote' $(touch {canary}); exit 3"

    def tool(args):
        return subprocess.run([str(helper), "tool", "run_in_sandbox", json.dumps(args)],
                              capture_output=True, text=True, env=env, timeout=60).stdout

    out = tool({"command": cmd})
    calls = [json.loads(l) for l in log.read_text().splitlines()]
    check("lệnh không chạy trên máy thật", not canary.exists())
    check("lệnh tới hộp cát nguyên vẹn", f'ran: {json.dumps(["bash", "-c", cmd])}' in out, out)
    check("báo mã thoát", "(exit code 3)" in out, out)
    check("có dòng nhắc dữ liệu từ hộp cát", out.startswith("(Output from the isolated sandbox"))
    runs = [c for c in calls if c[0] == "run"]
    box = [c for c in runs if "samhie-sandbox" == c[c.index("--name") + 1]][0]
    proxy = [c for c in runs if "samhie-sandbox-proxy" == c[c.index("--name") + 1]][0]
    check("mạng nội bộ --internal", ["network", "create", "--internal", "samhie-sandbox"] in calls)
    check("hộp cát chỉ có mạng nội bộ", [box[i + 1] for i, x in enumerate(box) if x == "--network"] == ["samhie-sandbox"])
    check("không gắn file/thư mục nào", not any(x in ("-v", "--volume", "--mount") or x.startswith("--volume")
                                                for c in runs for x in c))
    check("bỏ capability, giới hạn RAM/CPU", all(x in box for x in ["--cap-drop", "--memory", "--cpus", "--pids-limit"])
          and "no-new-privileges" in box)
    check("không tắt SELinux", not any("label=disable" in x or "label:disable" in x for c in runs for x in c))
    check("proxy nhận máy chủ DNS (biến SAMHIE_DNS)", any(x.startswith("SAMHIE_DNS=") for x in proxy))
    check("proxy nhận danh sách mặc định", any(x.startswith("SAMHIE_ALLOW=") and "pypi.org" in x for x in proxy))
    allow_file = tmp / "home/.config/samhie/sandbox-allowed-domains"
    check("chép danh sách cho người dùng sửa", allow_file.exists())

    # Lần hai: không build/tạo lại; sửa danh sách → chỉ proxy được tạo lại.
    log.write_text("")
    tool({"command": "true"})
    calls = [json.loads(l) for l in log.read_text().splitlines()]
    check("lần hai không tạo lại gì", not any(c[0] in ("build", "run") for c in calls), [c[0] for c in calls])
    allow_file.write_text("example.org\n")
    log.write_text("")
    tool({"command": "true"})
    calls = [json.loads(l) for l in log.read_text().splitlines()]
    reruns = [c[c.index("--name") + 1] for c in calls if c[0] == "run"]
    check("sửa danh sách → tạo lại proxy, giữ hộp cát", reruns == ["samhie-sandbox-proxy"], reruns)
    check("danh sách mới tới proxy", any(x == "SAMHIE_ALLOW=example.org" for c in calls for x in c))

    check("lệnh rỗng không chạy", "nothing was run" in tool({"command": "   "}))
    check("lệnh quá dài không chạy", "too long" in tool({"command": "x" * 2001}))
    r = subprocess.run([str(helper), "sandbox", "stop"], capture_output=True, text=True, env=env)
    calls = [json.loads(l) for l in log.read_text().splitlines()]
    check("stop: giết tiến trình trong hộp cát", r.stdout.strip() == "ok" and
          ["exec", "samhie-sandbox", "sh", "-c", "kill -9 -1"] in calls)
    r = subprocess.run([str(helper), "sandbox", "reset"], capture_output=True, text=True, env=env)
    calls = [json.loads(l) for l in log.read_text().splitlines()]
    check("reset: xoá hộp cát", r.stdout.strip() == "ok" and ["rm", "-f", "samhie-sandbox"] in calls)
    r = subprocess.run([str(helper), "sandbox", "status"], capture_output=True, text=True, env=env)
    check("status: in danh sách", "allowed sites: example.org" in r.stdout and r.stdout.strip().endswith("ok"), r.stdout)

print("\n" + (f"{failed} kiểm tra SAI." if failed else "Tất cả đều đúng."))
raise SystemExit(1 if failed else 0)
