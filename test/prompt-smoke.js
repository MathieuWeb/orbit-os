// Runs Electron against temporary application data; never touches saved user tabs.
const fs = require('fs');
const os = require('os');
const path = require('path');
const screenshot = path.join(os.tmpdir(), 'orbit-prompt-smoke.png');
if (!process.versions.electron) {
  const { spawnSync } = require('child_process');
  const result = spawnSync(require('electron'), [__filename], { encoding: 'utf8', timeout: 30000 });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.status !== 0 || !result.stdout.includes('PROMPT_SMOKE_OK')) process.exit(1);
  console.log(`Screenshot: ${screenshot}`);
} else {
  require('electron').app.setPath('appData', fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-prompt-test-')));
  process.env.AIT_SHOT = screenshot;
  process.env.AIT_EVAL = `
    (async () => {
      const check = (condition, message) => { if (!condition) throw new Error(message); };
      await openTab({ preset: 'shell', cwd: '/tmp' });
      const first = S.tabs[S.tabs.length - 1];
      let pasted = '';
      first.term.paste = (text) => { pasted = text; };
      const tricky = "/tmp/l'été $(touch nope).txt";
      addPromptFiles(first, [tricky, tricky, '/tmp/image.png', '/tmp/bad\\nname']);
      check(first.attachments.length === 2, 'Deduplicate attachments and reject control characters');
      const draft = first.composer.querySelector('textarea');
      draft.value = 'Analyse ces fichiers';
      first.composer.querySelector('.prompt-insert').click();
      check(pasted.includes(shellPath(tricky).trimEnd()), 'Shell-safe attachment insertion');
      check(!pasted.endsWith('\\r') && !pasted.endsWith('\\n'), 'Never auto-submit');
      check(draft.value === '' && first.attachments.length === 0, 'Clear inserted draft');
      await openTab({ preset: 'shell', cwd: '/tmp', beside: true });
      const second = S.tabs[S.tabs.length - 1];
      const drop = (target, file) => {
        const transfer = new DataTransfer(); transfer.setData('text/x-orbit-clip', file);
        const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer });
        target.dispatchEvent(event); check(event.defaultPrevented, 'Prevent file navigation');
      };
      drop(second.composer, '/tmp/specification.pdf');
      check(second.attachments.length === 1 && first.attachments.length === 0, 'Drop targets the correct pane');
      drop(first.el.querySelector('.term'), '/tmp/capture écran.png');
      check(pasted === shellPath('/tmp/capture écran.png'), 'Direct terminal drop');
      second.composer.querySelector('textarea').value = 'Résume ce document et propose les prochaines étapes.';
      second.composer.querySelector('textarea').focus();
      check(S.active === second.uid, 'Editor focus tracks active split pane');
      check(document.activeElement === second.composer.querySelector('textarea'), 'Editor keeps focus');
      second.composer.querySelector('.prompt-file').click();
      check(second.attachments.length === 0, 'Remove attachment');
      addPromptFiles(second, ['/tmp/specification.pdf']);
      console.log('PROMPT_SMOKE_OK');
    })()
  `;
  require('../main');
}
