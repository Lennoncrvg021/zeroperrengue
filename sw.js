// Troque a versão sempre que publicar mudanças no app.
const CACHE_NAME = 'zp-cache-v3';
const ASSETS = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png', './icon-maskable-512.png'];
const DIAS_ANTES_PADRAO = 3;
const LIMITE_VENCIDOS_DIAS = 30;

/* ---------------- Cache / offline ---------------- */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Páginas: tenta a rede primeiro (pega versão nova), cai no cache se offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copia = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('./index.html', copia));
          }
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('./index.html')))
    );
    return;
  }

  // Demais arquivos: responde do cache e atualiza em segundo plano.
  event.respondWith(
    caches.match(req).then((cached) => {
      const rede = fetch(req)
        .then((res) => {
          if (res.ok) {
            const copia = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copia));
          }
          return res;
        })
        .catch(() => cached);
      return cached || rede;
    })
  );
});

/* ---------------- IndexedDB (dados espelhados pela página) ---------------- */
function idbAbrir() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('zero-perrengue', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(chave) {
  return idbAbrir().then((db) => new Promise((resolve, reject) => {
    const q = db.transaction('kv', 'readonly').objectStore('kv').get(chave);
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  }));
}

function idbSet(chave, valor) {
  return idbAbrir().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(valor, chave);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }));
}

/* ---------------- Regras de vencimento (iguais às do index.html) ---------------- */
const pad2 = (n) => (n < 10 ? '0' : '') + n;
const dataISO = (d) => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());

function parseISO(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [a, m, d] = s.split('-').map(Number);
  return new Date(a, m - 1, d);
}

function diasAte(iso) {
  const d = parseISO(iso);
  if (!d) return null;
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  return Math.round((d - hoje) / 86400000);
}

function descreverPrazo(dias) {
  if (dias < -1) return 'venceu há ' + (-dias) + ' dias';
  if (dias === -1) return 'venceu ontem';
  if (dias === 0) return 'vence hoje';
  if (dias === 1) return 'vence amanhã';
  return 'em ' + dias + ' dias';
}

// Valores guardados em centavos (versao >= 2); dados antigos em reais.
let emCentavos = true;
const moeda = (v) => {
  const reais = emCentavos ? (Number(v) || 0) / 100 : (Number(v) || 0);
  try { return reais.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
  catch (e) { return 'R$ ' + reais.toFixed(2).replace('.', ','); }
};
const nomeExibicao = (it) => it.nome + (it.parcela ? ' ' + it.parcela.n + '/' + it.parcela.total : '');

function calcularPendencias(estado, notificados) {
  const cfg = estado.config && !isNaN(Number(estado.config.diasAntes)) ? Number(estado.config.diasAntes) : DIAS_ANTES_PADRAO;
  const lista = [];
  for (const it of estado.lancamentos || []) {
    if (it.confirmado || !it.vencimento) continue;
    const dias = diasAte(it.vencimento);
    if (dias === null || dias < -LIMITE_VENCIDOS_DIAS) continue;
    const etapa = dias < 0 ? 'vencido' : dias === 0 ? 'hoje' : dias <= cfg ? 'antes' : null;
    if (!etapa) continue;
    const chave = it.id + '|' + it.vencimento + '|' + etapa;
    if (notificados[chave]) continue;
    lista.push({ item: it, dias, chave });
  }
  return lista.sort((a, b) => a.dias - b.dias);
}

async function checarVencimentos() {
  const estado = await idbGet('estado');
  if (!estado) return;
  emCentavos = Number(estado.versao) >= 2;
  const notificados = (await idbGet('notificados')) || {};
  const lista = calcularPendencias(estado, notificados);
  if (!lista.length) return;

  let titulo, corpo;
  if (lista.length === 1) {
    const p = lista[0];
    const acao = p.item.tipo === 'entrada' ? 'Receber' : 'Pagar';
    titulo = acao + ': ' + nomeExibicao(p.item) + ' ' + descreverPrazo(p.dias);
    const d = parseISO(p.item.vencimento);
    corpo = moeda(p.item.valor) + ' · vencimento ' + pad2(d.getDate()) + '/' + pad2(d.getMonth() + 1);
  } else {
    titulo = lista.length + ' lançamentos pedem atenção';
    corpo = lista.slice(0, 4).map((p) =>
      '• ' + (p.item.tipo === 'entrada' ? 'Receber ' : 'Pagar ') + nomeExibicao(p.item) + ' — ' + descreverPrazo(p.dias) + ' (' + moeda(p.item.valor) + ')'
    ).join('\n') + (lista.length > 4 ? '\n+ ' + (lista.length - 4) + ' outro(s)' : '');
  }

  await self.registration.showNotification(titulo, {
    body: corpo,
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: 'zp-vencimentos',
    renotify: true,
    lang: 'pt-BR',
    data: { url: './index.html' }
  });

  const hoje = dataISO(new Date());
  lista.forEach((p) => { notificados[p.chave] = hoje; });
  await idbSet('notificados', notificados);
}

/* ---------------- Verificação em segundo plano (Chrome/Android, app instalado) ---------------- */
self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'checar-vencimentos') {
    event.waitUntil(checarVencimentos().catch(() => {}));
  }
});

/* ---------------- Toque na notificação abre o app ---------------- */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const alvo = new URL((event.notification.data && event.notification.data.url) || './index.html', self.location.href).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((janelas) => {
      for (const j of janelas) {
        if (j.url.startsWith(self.registration.scope) && 'focus' in j) return j.focus();
      }
      return self.clients.openWindow(alvo);
    })
  );
});
