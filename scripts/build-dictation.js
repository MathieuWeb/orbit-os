const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
if (process.platform !== 'darwin') process.exit(0);
const root = path.join(__dirname, '..');
fs.mkdirSync(path.join(root, 'build'), { recursive: true });
const args = ['clang', '-fobjc-arc', '-fblocks', '-mmacosx-version-min=12.0',
  '-framework', 'Foundation', '-framework', 'AVFoundation', '-framework', 'Speech',
  path.join(root, 'native/dictation.m'), '-sectcreate', '__TEXT', '__info_plist',
  path.join(root, 'native/dictation-info.plist'), '-o', path.join(root, 'build/orbit-dictation')];
const defaultSDK = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim();
const sdkRoot = path.dirname(defaultSDK);
const sdks = [defaultSDK, ...fs.readdirSync(sdkRoot).filter((name) => /^MacOSX\d+\.\d+\.sdk$/.test(name))
  .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map((name) => path.join(sdkRoot, name))];
let compiled = false, failure;
for (const sdk of [...new Set(sdks)]) {
  try {
    execFileSync('xcrun', [...args, '-isysroot', sdk], { stdio: 'pipe' });
    console.log(`Dictation helper built with ${path.basename(sdk)}`);
    compiled = true; break;
  } catch (error) { failure = error; }
}
if (!compiled) { process.stderr.write(failure.stderr || failure.message); process.exit(1); }
execFileSync('codesign', ['--force', '--sign', '-', path.join(root, 'build/orbit-dictation')], { stdio: 'inherit' });
