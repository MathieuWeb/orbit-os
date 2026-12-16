/* Each terminal keeps its own editable draft and attachments. */
let voiceSession = null;

function setupPrompt(tab) {
  tab.attachments = [];
  const composer = document.createElement('div');
  composer.className = 'prompt-composer';
  composer.innerHTML = `<div class="prompt-files" aria-label="Fichiers joints"></div>
    <textarea class="prompt-draft" rows="2" aria-label="Brouillon du prompt" placeholder="Écrire, dicter ou glisser des fichiers ici…"></textarea>
    <div class="prompt-actions">
      <button type="button" class="prompt-attach">+ Fichiers</button>
      <select class="prompt-language" aria-label="Langue de dictée"><option value="fr-FR">Français</option><option value="en-US">English</option></select>
      <button type="button" class="prompt-mic" aria-pressed="false">Dicter</button>
      <span class="prompt-status" role="status" aria-live="polite">⌘↵ pour insérer</span>
      <button type="button" class="prompt-insert" title="Insérer dans le terminal, puis appuyer sur Entrée pour envoyer">Insérer ↗</button>
    </div>`;
  tab.el.appendChild(composer);
  tab.composer = composer;
  const draft = composer.querySelector('textarea');
  composer.addEventListener('mousedown', (event) => event.stopPropagation());
  composer.addEventListener('focusin', () => {
    // Keep split-pane focus in sync without taking focus away from the editor.
    if (S.active !== tab.uid) {
      S.active = tab.uid; renderTabs();
      document.querySelectorAll('.pane').forEach((pane) => pane.classList.toggle('focused', !!S.pair && pane === tab.el));
    }
  });
  composer.querySelector('.prompt-attach').onclick = async () => {
    try { addPromptFiles(tab, await api.chooseFiles()); } catch (error) { toast(error.message); }
  };
  composer.querySelector('.prompt-insert').onclick = () => {
    if (!tab.pty || tab.exited) return toast('Ce terminal est fermé ou en cours de démarrage.');
    if (voiceSession?.tab === tab) return toast('Arrêtez la dictée avant d’insérer le prompt.');
    const text = [draft.value.trim(), ...tab.attachments.map((file) => shellPath(file).trimEnd())].filter(Boolean).join(' ');
    if (!text) return draft.focus();
    tab.lastPoke = Date.now();
    activate(tab.uid);
    tab.term.paste(text);
    draft.value = ''; tab.attachments = []; renderPromptFiles(tab);
    tab.term.focus();
  };
  draft.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !event.isComposing) {
      event.preventDefault(); composer.querySelector('.prompt-insert').click();
    }
  });
  composer.querySelector('.prompt-mic').onclick = () => toggleDictation(tab);
}

function addPromptFiles(tab, paths) {
  const valid = paths.filter((p) => p && !/[\x00-\x1f\x7f]/.test(p));
  if (valid.length !== paths.length) toast('Un fichier a été ignoré : son chemin contient des caractères de contrôle.');
  tab.attachments = [...new Set([...tab.attachments, ...valid])];
  renderPromptFiles(tab);
}
function renderPromptFiles(tab) {
  const list = tab.composer.querySelector('.prompt-files');
  list.replaceChildren();
  for (const file of tab.attachments) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'prompt-file';
    button.textContent = `${base(file)} ×`; button.title = file;
    button.setAttribute('aria-label', `Retirer ${base(file)}`);
    button.onclick = () => { tab.attachments = tab.attachments.filter((p) => p !== file); renderPromptFiles(tab); };
    list.appendChild(button);
  }
}

async function toggleDictation(tab) {
  if (voiceSession) {
    if (voiceSession.tab !== tab) return toast('Une dictée est déjà ouverte dans un autre onglet.');
    voiceSession.stopping = true;
    tab.composer.querySelector('.prompt-status').textContent = 'Finalisation…';
    await api.stopDictation(); return;
  }
  if (!tab.pty || tab.exited) return toast('Ouvrez un terminal avant de dicter.');
  const draft = tab.composer.querySelector('textarea');
  voiceSession = { tab, before: draft.value.slice(0, draft.selectionStart), after: draft.value.slice(draft.selectionEnd), draft };
  draft.readOnly = true;
  const button = tab.composer.querySelector('.prompt-mic');
  button.textContent = 'Arrêter'; button.setAttribute('aria-pressed', 'true');
  tab.composer.querySelector('.prompt-language').disabled = true;
  tab.composer.querySelector('.prompt-status').textContent = 'Autorisation du microphone…';
  try { await api.startDictation(tab.composer.querySelector('.prompt-language').value); }
  catch (error) { toast(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); resetDictation(); }
}
function resetDictation() {
  if (!voiceSession) return;
  const { tab, draft } = voiceSession;
  draft.readOnly = false;
  const button = tab.composer.querySelector('.prompt-mic');
  button.textContent = 'Dicter'; button.setAttribute('aria-pressed', 'false');
  tab.composer.querySelector('.prompt-language').disabled = false;
  tab.composer.querySelector('.prompt-status').textContent = '⌘↵ pour insérer';
  voiceSession = null;
}
function cancelTabDictation(tab) {
  if (voiceSession?.tab === tab) { api.stopDictation(); resetDictation(); }
}
api.onDictation((event) => {
  if (!voiceSession) return;
  const { tab, before, after, draft } = voiceSession;
  if (event.type === 'text') draft.value = before + (before && !/\s$/.test(before) ? ' ' : '') + event.text + (after && !/^\s/.test(after) ? ' ' : '') + after;
  if (event.type === 'listening') tab.composer.querySelector('.prompt-status').textContent = 'Écoute locale… (60 s max.)';
  if (event.type === 'error') toast(event.message);
  if (event.type === 'end') resetDictation();
});

document.addEventListener('dragover', (event) => {
  const types = [...event.dataTransfer.types];
  if (!types.includes('Files') && !types.includes('text/x-orbit-clip')) return;
  event.preventDefault();
  const pane = event.target.closest('.pane');
  document.querySelectorAll('.pane.drop-target').forEach((el) => { if (el !== pane) el.classList.remove('drop-target'); });
  if (pane) { pane.classList.add('drop-target'); event.dataTransfer.dropEffect = 'copy'; }
});
document.addEventListener('dragleave', (event) => {
  const pane = event.target.closest('.pane');
  if (pane && !pane.contains(event.relatedTarget)) pane.classList.remove('drop-target');
});
document.addEventListener('drop', (event) => {
  document.querySelectorAll('.drop-target').forEach((pane) => pane.classList.remove('drop-target'));
  const types = [...event.dataTransfer.types];
  if (!types.includes('Files') && !types.includes('text/x-orbit-clip')) return;
  event.preventDefault();
  const tab = S.tabs.find((t) => t.el === event.target.closest('.pane'));
  if (!tab || !tab.pty || tab.exited) return toast('Déposez les fichiers dans un terminal ouvert.');
  const clip = event.dataTransfer.getData('text/x-orbit-clip');
  let paths;
  try { paths = clip ? [clip] : [...event.dataTransfer.files].map((file) => api.filePath(file)).filter(Boolean); }
  catch { return toast('Impossible de lire ces fichiers. Utilisez le bouton Fichiers.'); }
  if (!paths.length) return toast('Glissez un fichier enregistré sur votre Mac.');
  if (event.target.closest('.prompt-composer')) {
    addPromptFiles(tab, paths); tab.composer.querySelector('textarea').focus();
  } else {
    const valid = paths.filter((p) => !/[\x00-\x1f\x7f]/.test(p));
    if (valid.length !== paths.length) toast('Un chemin contenant des caractères de contrôle a été ignoré.');
    if (valid.length) { activate(tab.uid); tab.lastPoke = Date.now(); tab.term.paste(valid.map(shellPath).join('')); tab.term.focus(); }
  }
});
