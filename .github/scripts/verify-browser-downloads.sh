#!/usr/bin/env bash
# Collect official browser bytes before adopting their checksums (issue 6046).
set -euo pipefail
version="${1:?exact playwright-core version required}"
out="${2:?output directory required}"
case "$version" in *[!a-zA-Z0-9.-]*|'') echo 'Invalid version' >&2; exit 1 ;; esac
mkdir -p "$out"
python3 - "$version" "$out" <<'PY'
import base64, hashlib, io, json, pathlib, sys, tarfile, urllib.request, zipfile
version, output = sys.argv[1], pathlib.Path(sys.argv[2])
def download(url):
    with urllib.request.urlopen(url, timeout=120) as response:
        return response.read()
meta = json.loads(download('https://registry.npmjs.org/playwright-core/' + version))
data = download(meta['dist']['tarball'])
assert 'sha512-' + base64.b64encode(hashlib.sha512(data).digest()).decode() == meta['dist']['integrity'], 'npm integrity mismatch'
package = tarfile.open(fileobj=io.BytesIO(data), mode='r:gz')
browsers = {b['name']: b for b in json.load(package.extractfile('package/browsers.json'))['browsers']}
(output / 'playwright-core.tgz').write_bytes(data)
record = {'package': version, 'packageSha256': hashlib.sha256(data).hexdigest(), 'integrity': meta['dist']['integrity'], 'browsers': browsers, 'archives': {}}
for arch, platform in [('amd64', 'linux64'), ('arm64', 'linux-arm64')]:
    for name, stem, exe in [('chromium', 'chrome', 'chrome'), ('headless_shell', 'chrome-headless-shell', 'chrome-headless-shell'), ('ffmpeg', 'ffmpeg', 'ffmpeg-linux')]:
        if name == 'ffmpeg':
            rev = browsers['ffmpeg']['revision']
            suffix = 'linux' if arch == 'amd64' else 'linux-arm64'
            url = f'https://cdn.playwright.dev/builds/ffmpeg/{rev}/ffmpeg-{suffix}.zip'
            member = exe
        else:
            browser = browsers['chromium' if name == 'chromium' else 'chromium-headless-shell']
            rev = browser['revision']
            url = f'https://cdn.playwright.dev/builds/cft/{browser["browserVersion"]}/{platform}/{stem}-{platform}.zip'
            member = f'{stem}-{platform}/{exe}'
        blob = download(url)
        archive = zipfile.ZipFile(io.BytesIO(blob))
        info = archive.getinfo(member)
        assert info.external_attr >> 16 & 0o111, f'Not executable: {member}'
        assert archive.testzip() is None, f'Corrupt archive: {url}'
        key = f'{name}_{arch}'
        (output / f'{key}.zip').write_bytes(blob)
        record['archives'][key] = {'url': url, 'revision': rev, 'sha256': hashlib.sha256(blob).hexdigest(), 'bytes': len(blob), 'executable': member}
        print(key, json.dumps(record['archives'][key]), flush=True)
(output / 'provenance.json').write_text(json.dumps(record, indent=2) + '\n')
PY
