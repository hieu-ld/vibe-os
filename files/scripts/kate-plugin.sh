#!/usr/bin/env bash
# Build plugin Kate "samhiekate" (kate/samhie-kate.cpp): terminal làm
# tab trong vùng editor như VS Code. Mã nguồn được containerfile module chép
# vào /tmp/samhie-kate (recipes/common.yml). Plugin chỉ được BẬT qua file phiên
# của từng người dùng — user-setup bước 0h.
#
# Như samhie-style.sh: đồ build (kho Fedora) cài rồi GỠ bằng dnf history undo
# (gói sẵn có bị ghim bản lúc cài), image chỉ giữ file .so. Build lỗi thì build image dừng.
set -oue pipefail

SRC=/tmp/samhie-kate
DEST=/usr/lib64/qt6/plugins/kf6/ktexteditor/samhiekateplugin.so

# Ghim mọi gói sẵn có ở bản đang cài trước khi cài đồ build, để undo chỉ còn là
# gỡ gói — lý do (glibc.i686 ở bản NVIDIA, 2026-12-17) ghi ở samhie-style.sh.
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

dnf5 -y install --setopt=install_weak_deps=False cmake gcc-c++ extra-cmake-modules qt6-qtbase-devel \
    kf6-ktexteditor-devel kf6-kparts-devel kf6-kxmlgui-devel kf6-kcoreaddons-devel kf6-kwidgetsaddons-devel

# Chốt chặn: không gói sẵn có nào bị đổi bản.
CHANGED=$(LC_ALL=C comm -23 <(echo "$BEFORE") <(rpm -qa | LC_ALL=C sort))
if [ -n "$CHANGED" ]; then
    echo "kate-plugin: build deps changed packages already in the image:" >&2
    echo "$CHANGED" >&2
    exit 1
fi

cmake -S "$SRC" -B "$SRC/build" -DCMAKE_BUILD_TYPE=Release
cmake --build "$SRC/build"
install -Dm755 "$SRC/build/samhiekateplugin.so" "$DEST"

# Kate tìm plugin qua metadata JSON nhúng trong mục ELF .note.qt.metadata —
# thiếu tên plugin ở đó là Kate không thấy (kiểm TRƯỚC khi gỡ binutils).
objcopy -O binary --only-section=.note.qt.metadata "$DEST" "$SRC/meta.bin"
grep -q "Samhie's VS Code-style Kate" "$SRC/meta.bin" || { echo "samhiekateplugin.so: no plugin metadata" >&2; exit 1; }

dnf5 -y history undo last
restore_lock
trap - EXIT
rm -rf "$SRC"
echo "samhie Kate plugin: $DEST ($(rpm -q kate))"
