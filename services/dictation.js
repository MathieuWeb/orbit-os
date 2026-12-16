const { spawn } = require('child_process');
const fs = require('fs');
let current = null;

function start(binary, locale, emit) {
  if (current) throw new Error('Une dictée est déjà en cours.');
  if (process.platform !== 'darwin') throw new Error('La dictée native nécessite macOS.');
  if (!['fr-FR', 'en-US'].includes(locale)) throw new Error('Langue de dictée inconnue.');
  if (!fs.existsSync(binary)) throw new Error('Assistant vocal absent. Lancez npm run build:dictation puis redémarrez Orbit OS.');
  const child = spawn(binary, [locale], { stdio: ['pipe', 'pipe', 'pipe'] });
  const session = current = { child, timer: null };
  let buffer = '', ended = false, reported = false;
  const done = () => {
    clearTimeout(session.timer);
    if (current === session) current = null;
    if (!ended) { ended = true; emit({ type: 'end' }); }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (data) => {
    buffer += data;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      try {
        const event = JSON.parse(line);
        if (event.type === 'end') ended = true;
        if (event.type === 'error') reported = true;
        emit(event);
      } catch {}
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', (error) => { reported = true; emit({ type: 'error', message: error.message }); done(); });
  child.on('close', (code, signal) => {
    if (!reported && (code || signal)) emit({ type: 'error', message: 'La dictée a été interrompue. Vérifiez les autorisations du microphone et de reconnaissance vocale.' });
    done();
  });
  return true;
}
function stop() {
  if (!current) return;
  current.child.stdin.end('stop\n');
  if (!current.timer) current.timer = setTimeout(() => current?.child.kill(), 5000);
}
function cancel() { if (current) { clearTimeout(current.timer); current.child.kill(); current = null; } }
module.exports = { start, stop, cancel };
