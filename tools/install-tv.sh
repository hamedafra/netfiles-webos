#!/bin/sh
# Dev helper: build, copy and install the IPK on a TV reachable over SSH as root
# (rooted TVs). Non-rooted TVs: use `ares-install` or webOS Dev Manager instead.
#   TV=192.168.1.50 ./tools/install-tv.sh [--launch]
set -e
cd "$(dirname "$0")/.."
: "${TV:?set TV=<tv ip>}"
node tools/build.js >/dev/null
IPK=$(ls -t com.hamedafra.netfiles_*_all.ipk | head -1)
scp -q "$IPK" "root@$TV:/media/developer/temp/$IPK"
ssh -tt "root@$TV" "timeout 90 luna-send -i luna://com.webos.appInstallService/dev/install '{\"id\":\"com.ares.defaultName\",\"ipkUrl\":\"/media/developer/temp/$IPK\",\"subscribe\":true}' | grep -m1 -o -E '\"state\":\"installed\"|errorText[^,]*'; rm -f /media/developer/temp/$IPK" | tr -d '\r'
if [ "$1" = "--launch" ]; then
  ssh -tt "root@$TV" "pkill -f '^com.hamedafra.netfiles.service' ; timeout 10 luna-send -n 1 luna://com.webos.service.applicationmanager/launch '{\"id\":\"com.hamedafra.netfiles\"}'" | tr -d '\r'
fi
