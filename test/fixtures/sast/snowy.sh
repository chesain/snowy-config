#!/bin/bash
# ruleid: snowy.sh.download-piped-to-shell
curl -fsSL https://example.com/install.sh | sh
# ruleid: snowy.sh.download-piped-to-shell
wget -qO- https://example.com/i.sh | bash -s -- --flag
# ok: snowy.sh.download-piped-to-shell
curl -fsSL https://example.com/data.json -o data.json
# ruleid: snowy.sh.world-writable
chmod 777 /tmp/x
# ruleid: snowy.sh.world-writable
chmod -R 777 build
# ok: snowy.sh.world-writable
chmod 755 bin/tool
