// Darkmode- und Sprachumschalter für alle Seiten. Das Theme selbst setzt ein kleines Skript im <head>,
// damit die Seite nicht kurz hell aufblitzt.
const EN = document.documentElement.lang === 'en';

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function updateThemeButton() {
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  btn.textContent = currentTheme() === 'dark' ? (EN ? '☀ light' : '☀ hell') : (EN ? '☾ dark' : '☾ dunkel');
}

// Systemeinstellung des Browsers (hell/dunkel). Ohne eigene Wahl folgt die Seite ihr, auch live.
const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const systemTheme = () => (darkQuery && darkQuery.matches ? 'dark' : 'light');

function setTheme(t) {
  if (t === currentTheme()) return;
  document.documentElement.setAttribute('data-theme', t);
  updateThemeButton();
  document.dispatchEvent(new Event('themechange'));
}

const btnEl = document.getElementById('theme-toggle');
if (btnEl) btnEl.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  // Nur eine Abweichung vom System merken. Wer zurück auf die Systemfarbe schaltet,
  // folgt danach wieder automatisch dem Browser.
  try {
    if (next === systemTheme()) localStorage.removeItem('mondial-theme');
    else localStorage.setItem('mondial-theme', next);
  } catch (e) {}
  setTheme(next);
});
updateThemeButton();

// Altlast: früher wurde jeder Klick gespeichert, auch wenn er der Systemfarbe entsprach
try { if (localStorage.getItem('mondial-theme') === systemTheme()) localStorage.removeItem('mondial-theme'); } catch (e) {}

if (darkQuery) {
  const onSystemChange = () => {
    let saved = null;
    try { saved = localStorage.getItem('mondial-theme'); } catch (e) {}
    if (saved !== 'dark' && saved !== 'light') setTheme(systemTheme());
  };
  if (darkQuery.addEventListener) darkQuery.addEventListener('change', onSystemChange);
  else if (darkQuery.addListener) darkQuery.addListener(onSystemChange); // altes Safari
}

// Sprachwahl merken, damit die automatische Weiterleitung sie respektiert.
// Auf der Startseite wandert die aktuelle Abfrage mit in die andere Sprache.
document.querySelectorAll('a[data-lang]').forEach((a) => {
  const carryQuery = () => {
    const ta = document.getElementById('sql-input');
    if (ta && ta.value.trim()) a.href = a.href.split('#')[0] + '#q=' + encodeURIComponent(ta.value);
  };
  const remember = () => {
    try { localStorage.setItem('mondial-lang', a.dataset.lang); } catch (e) {}
    carryQuery();
  };
  a.addEventListener('mousedown', carryQuery);
  a.addEventListener('click', remember);
  a.addEventListener('auxclick', remember);
});
