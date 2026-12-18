// O ingresso chega no fragmento (#t=...), que não é enviado ao servidor na navegação.
// Apagamos o fragmento do histórico antes de qualquer outra coisa.
(async () => {
  const token = new URLSearchParams(location.hash.slice(1)).get('t');
  history.replaceState(null, '', '/entrar');
  const msg = document.getElementById('msg');
  if (!token) { msg.textContent = 'Abra o painel pelo launcher da Clarinha (Clarinha.exe → Abrir painel).'; return; }
  const r = await fetch('/api/entrar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  if (r.ok) location.replace('/painel');
  else msg.textContent = (await r.json().catch(() => ({}))).erro || 'Ingresso inválido.';
})();
