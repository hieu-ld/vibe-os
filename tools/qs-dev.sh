#!/bin/bash
# Thử nhanh Quickshell của repo trên máy đang chạy Samhie, khỏi build image:
# chép files/system/usr/share/samhie/quickshell ra ~/.cache/samhie-qs-dev rồi
# chạy nó THAY bản trong image (cùng biến môi trường như samhie.lua).
#   tools/qs-dev.sh           chạy bản của repo
#   tools/qs-dev.sh restore   về lại bản trong image (khởi động lại máy cũng vậy)
#   tools/qs-dev.sh settings [trang]
#                             mở app Settings của repo — Settings là tiến trình
#                             riêng, mở từ menu/phím tắt thì LUÔN là bản image
#                             (/usr/libexec/samhie/settings)
# Log: ~/.cache/samhie-qs-dev.log, ~/.cache/samhie-settings-dev.log
repo=$(cd "$(dirname "$0")/.." && pwd)
dev=$HOME/.cache/samhie-qs-dev
if [ "${1:-}" = settings ]; then
    pkill -f '^quickshell -n -p .*/settings\.qml$'; sleep 0.5
    rm -rf "$dev-settings"
    cp -a "$repo/files/system/usr/share/samhie/quickshell" "$dev-settings"
    cd /
    SAMHIE_SETTINGS_PAGE=${2:-} setsid -f quickshell -n -p "$dev-settings/settings.qml" \
        >"$HOME/.cache/samhie-settings-dev.log" 2>&1 </dev/null
    sleep 2
    pgrep -af '^quickshell -n -p .*/settings\.qml$'
    exit
fi
pkill -x quickshell; sleep 0.5
if [ "${1:-}" = restore ]; then
    p=/usr/share/samhie/quickshell
    unset SAMHIE_ASSISTANT_HELPER SAMHIE_SANDBOX_DIR
else
    rm -rf "$dev"
    cp -a "$repo/files/system/usr/share/samhie/quickshell" "$dev"
    p=$dev
    # Script S-bot của repo (lệnh `assistant chat …` có thể chưa có trong
    # image, /usr chỉ đọc): chép ra $dev-bin, khung chat dùng nó qua
    # SAMHIE_ASSISTANT_HELPER. Dịch vụ model vẫn chạy bản image.
    rm -rf "$dev-bin"
    mkdir -p "$dev-bin"
    cp -a "$repo/files/system/usr/libexec/samhie/assistant" \
          "$repo/files/system/usr/libexec/samhie/assistant-journal" "$dev-bin/"
    cp -a "$repo/files/system/usr/share/samhie/sandbox" "$dev-bin/sandbox"
    export SAMHIE_ASSISTANT_HELPER=$dev-bin/assistant
    export SAMHIE_SANDBOX_DIR=$dev-bin/sandbox
    # Cú bấm chuột báo cho S-bot (samhie.lua của repo có, image cũ thì chưa):
    # thêm vào Hyprland đang chạy, mất khi Hyprland nạp lại cấu hình.
    if command -v hyprctl >/dev/null && ! hyprctl binds 2>/dev/null | grep -q assistant-click; then
        hyprctl eval 'hl.bind("mouse:272", hl.dsp.global("samhie:assistant-click"), { non_consuming = true })' >/dev/null
    fi
fi
cd /
SAMHIE_SHELL=/usr/share/samhie/quickshell \
SAMHIE_WALLPAPER=$(readlink -f /usr/share/backgrounds/samhie/samhie.png) \
SAMHIE_WALLPAPER_LIGHT=$(readlink -f /usr/share/backgrounds/samhie/samhie-light.png) \
run=(quickshell -n -p "$p")
# bản image chạy qua /usr/libexec/samhie/shell (tự bật lại khi bị tắt ngoài ý muốn) như lúc đăng nhập
[ "${1:-}" = restore ] && [ -x /usr/libexec/samhie/shell ] && run=(/usr/libexec/samhie/shell "$p")
setsid -f "${run[@]}" >"$HOME/.cache/samhie-qs-dev.log" 2>&1 </dev/null
sleep 2
pgrep -a -x quickshell
