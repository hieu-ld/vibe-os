#!/usr/bin/env bash
# Build widget style "samhie" (style/samhie-style.cpp: QProxyStyle bọc Kvantum,
# vẽ những chỗ theme Kvantum không vẽ được — docs/NOTES.md giai đoạn 4).
# kdeglobals chọn nó (widgetStyle=samhie). Mã nguồn được containerfile module
# chép vào /tmp/samhie-style (recipes/common.yml).
#
# Đồ build (cmake, gcc, header Qt + KF6WidgetsAddons — kho Fedora) cài rồi GỠ bằng dnf history
# undo: image chỉ giữ lại đúng file .so. Lúc cài, mọi gói sẵn có bị ghim ở bản
# đang cài (versionlock, xem dưới) để undo chỉ là gỡ. Build lỗi thì build image dừng.
set -oue pipefail

SRC=/tmp/samhie-style
DEST=/usr/lib64/qt6/plugins/styles/libsamhie.so

# Ghim mọi gói ĐÃ CÓ trong image ở đúng bản đang cài (versionlock) trước khi
# cài đồ build: dnf chỉ được THÊM gói (kéo bản -devel khớp, kể cả từ
# updates-archive), không được nâng gói sẵn có. Không ghim thì khi Fedora đẩy
# bản vá mới hơn image nền (2026-12-17: glibc 2.43-9 → 2.43-10), glibc-devel kéo
# glibc lên, và bản NVIDIA có thêm glibc.i686 — `history undo` phải hạ nó về bản
# cũ mà updates-archive không có bản i686 → "no match for glibc-2.43-9.fc44.i686",
# build image dừng. Có ghim thì undo chỉ còn là gỡ gói, luôn chạy được.
LOCK=/etc/dnf/versionlock.toml
restore_lock() {
    rm -f "$LOCK"
    if [ -e "$LOCK.samhie-bak" ]; then mv "$LOCK.samhie-bak" "$LOCK"; fi
}
if [ -e "$LOCK" ]; then mv "$LOCK" "$LOCK.samhie-bak"; fi
trap restore_lock EXIT
mkdir -p /etc/dnf
rpm -qa --qf '%{NAME} %{EPOCHNUM}:%{VERSION}-%{RELEASE}\n' | grep -v '^gpg-pubkey ' | LC_ALL=C sort -u | awk '
    BEGIN { print "version = \"1.0\"" }
    { printf "[[packages]]\nname = \"%s\"\n[[packages.conditions]]\nkey = \"evr\"\ncomparator = \"=\"\nvalue = \"%s\"\n", $1, $2 }
' > "$LOCK"
BEFORE=$(rpm -qa | LC_ALL=C sort)

dnf5 -y install --setopt=install_weak_deps=False cmake gcc-c++ qt6-qtbase-devel kf6-kwidgetsaddons-devel

# Chốt chặn: không gói sẵn có nào bị đổi bản (nếu có, undo sẽ lại hỏng như trên).
CHANGED=$(LC_ALL=C comm -23 <(echo "$BEFORE") <(rpm -qa | LC_ALL=C sort))
if [ -n "$CHANGED" ]; then
    echo "samhie-style: build deps changed packages already in the image:" >&2
    echo "$CHANGED" >&2
    exit 1
fi

cmake -S "$SRC" -B "$SRC/build" -DCMAKE_BUILD_TYPE=Release
cmake --build "$SRC/build"
install -Dm755 "$SRC/build/libsamhie.so" "$DEST"

# Plugin phải khai khoá "samhie" (Q_PLUGIN_METADATA). Qt 6 cất metadata dạng
# CBOR trong mục ELF .note.qt.metadata — tách đúng mục đó ra mà tìm (objcopy
# có nhờ binutils, đi kèm gcc — kiểm TRƯỚC khi gỡ đồ build).
objcopy -O binary --only-section=.note.qt.metadata "$DEST" "$SRC/meta.bin"
grep -q samhie "$SRC/meta.bin" || { echo "libsamhie.so: no samhie key in plugin metadata" >&2; exit 1; }

dnf5 -y history undo last
restore_lock
trap - EXIT
rm -rf "$SRC"
echo "samhie style plugin: $DEST ($(rpm -q qt6-qtbase))"
