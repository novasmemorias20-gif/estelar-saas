import { PLANO_PRECOS, VAPID_PUBLIC_KEY } from './config.js';

const SUPABASE_URL = "https://lkankciqsldutuncuvyl.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_QAzF6HlUkYoAumTQCzKuVg_FEmhtwQ8";
const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const GOOGLE_AGENDA_HABILITADO = false; // true quando o app passar pela verificação do Google

/* ===================== UI: confirmação, aviso e carregamento ===================== */

function confirmarAcao(mensagem, opcoes) {
  opcoes = opcoes || {};
  const titulo = opcoes.titulo || 'Confirmar ação';
  const textoConfirmar = opcoes.textoConfirmar || 'Confirmar';
  const perigo = opcoes.perigo !== false; // por padrão trata como ação destrutiva
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal-card" role="alertdialog" aria-modal="true">
        <h3>${esc(titulo)}</h3>
        <p>${esc(mensagem)}</p>
        <div class="modal-acoes">
          <button class="btn btn-secundario" id="modalCancelarBtn" type="button">Cancelar</button>
          <button class="btn ${perigo ? 'btn-perigo' : ''}" id="modalConfirmarBtn" type="button">${esc(textoConfirmar)}</button>
        </div>
      </div>`;
    function fechar(resultado) {
      overlay.remove();
      resolve(resultado);
    }
    overlay.addEventListener('click', (e) => { if (e.target === overlay) fechar(false); });
    overlay.querySelector('#modalCancelarBtn').addEventListener('click', () => fechar(false));
    overlay.querySelector('#modalConfirmarBtn').addEventListener('click', () => fechar(true));
    document.body.appendChild(overlay);
    overlay.querySelector('#modalConfirmarBtn').focus();
  });
}

function mostrarToast(mensagem, tipo) {
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = `toast toast-${tipo || 'erro'}`;
  toast.textContent = mensagem;
  container.appendChild(toast);
  setTimeout(() => { toast.classList.add('toast-saindo'); setTimeout(() => toast.remove(), 250); }, 4000);
}

async function comCarregamento(botao, fn, textoCarregando) {
  if (!botao || botao.dataset.carregando === '1') return;
  const textoOriginal = botao.innerHTML;
  botao.dataset.carregando = '1';
  botao.disabled = true;
  botao.innerHTML = `<span class="spinner-btn"></span>${esc(textoCarregando === undefined ? 'Salvando...' : textoCarregando)}`;
  try {
    await fn();
  } finally {
    if (document.body.contains(botao)) {
      botao.disabled = false;
      botao.innerHTML = textoOriginal;
      delete botao.dataset.carregando;
    }
  }
}

function marcarCampoInvalido(el) {
  if (!el) return;
  el.classList.add('campo-invalido');
  el.focus();
  el.addEventListener('input', function limpar() { el.classList.remove('campo-invalido'); el.removeEventListener('input', limpar); }, { once: true });
}

/* ===================== MODO OFFLINE (cache local + fila de sincronização) =====================
   Guarda em IndexedDB uma cópia dos dados já vistos (pra abrir sem internet) e uma fila de
   ações feitas offline (hoje: status de OS), que é reenviada sozinha quando a conexão volta. */

const OFFLINE_DB_NOME = 'cosmosOffline';
const OFFLINE_DB_VERSAO = 1;

function offlineAbrirDB() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('IndexedDB indisponível')); return; }
    const req = indexedDB.open(OFFLINE_DB_NOME, OFFLINE_DB_VERSAO);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'chave' });
      if (!db.objectStoreNames.contains('fila')) db.createObjectStore('fila', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function offlineCacheSalvar(chave, dados) {
  try {
    const db = await offlineAbrirDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('cache', 'readwrite');
      tx.objectStore('cache').put({ chave, dados, atualizadoEm: Date.now() });
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* cache é best-effort — se falhar, segue sem cache */ }
}

async function offlineCacheLer(chave) {
  try {
    const db = await offlineAbrirDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('cache', 'readonly');
      const req = tx.objectStore('cache').get(chave);
      req.onsuccess = () => resolve(req.result ? req.result.dados : null);
      req.onerror = () => reject(req.error);
    });
  } catch (e) { return null; }
}

async function offlineFilaAdicionar(acao) {
  const item = Object.assign({ id: (crypto.randomUUID ? crypto.randomUUID() : 'a' + Date.now() + Math.random()), criadoEm: Date.now() }, acao);
  try {
    const db = await offlineAbrirDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('fila', 'readwrite');
      tx.objectStore('fila').put(item);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* sem IndexedDB não dá pra enfileirar — chamador trata o erro */ throw e; }
  offlineAtualizarIndicador();
  return item;
}

async function offlineFilaListar() {
  try {
    const db = await offlineAbrirDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('fila', 'readonly');
      const req = tx.objectStore('fila').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } catch (e) { return []; }
}

async function offlineFilaRemover(id) {
  try {
    const db = await offlineAbrirDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('fila', 'readwrite');
      tx.objectStore('fila').delete(id);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  } catch (e) { /* ignora */ }
}

let offlineSincronizando = false;
async function offlineSincronizar() {
  if (offlineSincronizando || !navigator.onLine) return;
  offlineSincronizando = true;
  try {
    const fila = (await offlineFilaListar()).sort((a, b) => a.criadoEm - b.criadoEm);
    for (const item of fila) {
      try {
        let ok = false;
        if (item.tipo === 'os_status_funcionario') {
          const { error } = await supabaseClient.rpc('funcionario_atualizar_status_os', { p_os_id: item.osId, p_novo_status: item.novoStatus });
          ok = !error;
        } else if (item.tipo === 'os_atualizar') {
          const { error } = await supabaseClient.from('ordens_servico').update(item.dados).eq('id', item.osId);
          ok = !error;
        }
        if (ok) await offlineFilaRemover(item.id);
      } catch (e) { /* mantém na fila e tenta de novo na próxima sincronização */ }
    }
  } finally {
    offlineSincronizando = false;
    offlineAtualizarIndicador();
  }
}

async function offlineAtualizarIndicador() {
  const badge = document.getElementById('offlineIndicador');
  if (!badge) return;
  const fila = await offlineFilaListar();
  if (!navigator.onLine) {
    badge.className = 'offline-indicador visivel offline';
    badge.textContent = fila.length ? `🔌 Offline — ${fila.length} pendente${fila.length > 1 ? 's' : ''} pra sincronizar` : '🔌 Você está offline — mostrando os últimos dados salvos';
  } else if (fila.length) {
    badge.className = 'offline-indicador visivel sincronizando';
    badge.textContent = `🔄 Sincronizando ${fila.length} pendente${fila.length > 1 ? 's' : ''}...`;
  } else {
    badge.className = 'offline-indicador';
    badge.textContent = '';
  }
}

window.addEventListener('online', () => { offlineAtualizarIndicador(); offlineSincronizar(); });
window.addEventListener('offline', () => offlineAtualizarIndicador());
setInterval(offlineSincronizar, 30000);


// Assinatura paga vigente: ativa, OU cancelada pelo próprio cliente mas ainda dentro do período que ele já pagou
function acessoPagoVigente() {
  if (!empresaAtual) return false;
  if (empresaAtual.assinatura_status === 'ativa') return true;
  return !!(empresaAtual.cancelamento_solicitado_em && empresaAtual.assinatura_expira_em && new Date(empresaAtual.assinatura_expira_em) > new Date());
}

function temAcessoCompleto() {
  if (!empresaAtual) return false;
  if (empresaAtual.cortesia) return true;
  if (trialCompletoAtivo()) return true;
  return empresaAtual.plano === 'completo' && acessoPagoVigente();
}

function precisaEscolherPlano() {
  if (!empresaAtual) return false;
  if (empresaAtual.cortesia) return false;
  if (trialCompletoAtivo()) return false;
  if (empresaAtual.plano !== 'gratis' && acessoPagoVigente()) return false;
  return true;
}

function atualizarPrecosGate() {
  const cicloEl = document.getElementById('assinaturaCiclo');
  if (!cicloEl) return;
  const ciclo = cicloEl.value;
  const sufixo = ciclo === 'anual' ? '/ano' : '/mês';
  const b = document.getElementById('gatePrecoBasico');
  const c = document.getElementById('gatePrecoCompleto');
  const sufB = document.getElementById('gateCicloBasico');
  const sufC = document.getElementById('gateCicloCompleto');
  if (b) b.textContent = ciclo === 'anual' ? `R$ ${PLANO_PRECOS.basico.anual.toFixed(2).replace('.', ',')}` : `R$ ${PLANO_PRECOS.basico.mensal.toFixed(2).replace('.', ',')}`;
  if (c) c.textContent = ciclo === 'anual' ? `R$ ${PLANO_PRECOS.completo.anual.toFixed(2).replace('.', ',')}` : `R$ ${PLANO_PRECOS.completo.mensal.toFixed(2).replace('.', ',')}`;
  if (sufB) sufB.textContent = sufixo;
  if (sufC) sufC.textContent = sufixo;
}

function mostrarGatePlano() {
  const gate = document.getElementById('gatePlano');
  const shell = document.getElementById('appShell');
  if (!gate) return;
  gate.style.display = 'block';
  if (shell) shell.style.display = 'none';
  atualizarPrecosGate();
  if (!gate.dataset.wired) {
    gate.dataset.wired = '1';
    document.getElementById('assinaturaCiclo').addEventListener('change', atualizarPrecosGate);
    document.getElementById('gateBtnBasico').addEventListener('click', () => window.assinarPlano('basico'));
    document.getElementById('gateBtnCompleto').addEventListener('click', () => window.assinarPlano('completo'));
    document.getElementById('gateSair').addEventListener('click', sair);
  }
}

function trialCompletoAtivo() {
  return !!(empresaAtual && empresaAtual.trial_completo_expira_em && new Date(empresaAtual.trial_completo_expira_em) > new Date());
}

function trialCompletoElegivel() {
  return !!(empresaAtual && !empresaAtual.cortesia && !empresaAtual.trial_completo_usado && empresaAtual.plano !== 'completo');
}

function diasRestantesTrial() {
  if (!trialCompletoAtivo()) return 0;
  const ms = new Date(empresaAtual.trial_completo_expira_em) - new Date();
  return Math.max(1, Math.ceil(ms / 86400000));
}

async function iniciarTrialCompleto() {
  if (!trialCompletoElegivel()) return;
  const expira = new Date(Date.now() + 14 * 86400000).toISOString();
  const { error } = await supabaseClient.from('empresas').update({ trial_completo_expira_em: expira, trial_completo_usado: true }).eq('id', empresaAtual.id);
  if (!error) {
    empresaAtual.trial_completo_expira_em = expira;
    empresaAtual.trial_completo_usado = true;
    mostrarAba('inicio');
  }
}

function dispensarTrialBanner() {
  localStorage.setItem('trialBannerDispensado', '1');
  document.getElementById('cardTrialCompleto')?.remove();
}

function trialBannerHtml() {
  if (trialCompletoAtivo()) {
    const dias = diasRestantesTrial();
    return `
    <div class="card" id="cardTrialCompleto" style="background:linear-gradient(135deg,var(--azul-tinta),#fff); border-color:#bfdbfe;">
      <h3 style="font-size:15px; margin-bottom:4px;">🚀 Testando o Plano Completo</h3>
      <p class="note" style="margin-top:0;">Faltam <b>${dias} dia${dias > 1 ? 's' : ''}</b> pra seu teste acabar. Gostou do PMOC, da cobrança PIX e do relatório com fotos?</p>
      <button class="btn" id="btnVerPlanosTrial" style="margin-top:8px;">Assinar o Completo</button>
    </div>`;
  }
  if (trialCompletoElegivel() && localStorage.getItem('trialBannerDispensado') !== '1') {
    return `
    <div class="card" id="cardTrialCompleto" style="background:linear-gradient(135deg,var(--azul-tinta),#fff); border-color:#bfdbfe;">
      <h3 style="font-size:15px; margin-bottom:4px;">🚀 Teste o Plano Completo por 14 dias</h3>
      <p class="note" style="margin-top:0;">PMOC, cobrança PIX pro cliente, relatório com fotos e conta de ajudante — sem cartão, sem compromisso.</p>
      <div style="display:flex; gap:8px; margin-top:10px;">
        <button class="btn" id="btnIniciarTrial" style="margin-top:0; flex:1;">Testar grátis</button>
        <button class="btn btn-secundario" id="btnDispensarTrial" style="margin-top:0; flex:1;">Agora não</button>
      </div>
    </div>`;
  }
  return '';
}

function esc(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}


let empresaAtual = null;

const VALORES_PADRAO = { baseInstalacao:280, baseManutencao:100, baseHigienizacao:175, add9000:0, add12000:0, add18000:60, add24000:100, add30000:150, add36000:210, multMedio:1.15, multDificil:1.45, precoMetro:45, precoSuporte:60, precoEletrica:100, materiaisInstalacao:120, materiaisManutencao:35, addCassete:150, addPisoTeto:100, addDutado:250, baseCondMulti:200, baseCondVrf:500 };
const DADOS_EMPRESA_PADRAO = { cnpj: '', endereco: '', telefone: '', email: '' };

async function sair() {
  await supabaseClient.auth.signOut();
  window.location.href = "login.html";
}

let modoFuncionario = false;
let funcionarioNome = '';

async function iniciar() {
  try {
    document.documentElement.setAttribute('data-tema', localStorage.getItem(TEMA_ESCURO_KEY) === '1' ? 'escuro' : 'claro');
    aplicarModoVisual(decidirModoVisualInicial(), false);
    document.getElementById('btnAlternarModoTopo')?.addEventListener('click', alternarModoVisual);
    document.getElementById('btnAlternarModoSidebar')?.addEventListener('click', alternarModoVisual);
    if (!navigator.onLine) throw new Error('sem conexão');
    const { data: { session }, error: erroSessao } = await supabaseClient.auth.getSession();
    if (erroSessao) throw erroSessao;
    if (!session) { window.location.href = "login.html"; return; }

    let { data: empresa, error } = await supabaseClient.from("empresas").select("*").eq("user_id", session.user.id).maybeSingle();
    if (error) throw error;

    if (!empresa) {
      // Antes de criar uma empresa nova, verifica se esse login é de um FUNCIONÁRIO
      const { data: funcionario } = await supabaseClient.from('funcionarios').select('nome, empresa_id').eq('user_id', session.user.id).eq('ativo', true).maybeSingle();
      if (funcionario) {
        const { data: empresaFuncionario, error: erroEmpresaFunc } = await supabaseClient.from('empresas_visao_funcionario').select('*').eq('id', funcionario.empresa_id).maybeSingle();
        if (erroEmpresaFunc || !empresaFuncionario) throw new Error('Não foi possível carregar os dados da empresa.');
        modoFuncionario = true;
        funcionarioNome = funcionario.nome;
        empresaAtual = empresaFuncionario;
        offlineCacheSalvar('sessao_identidade', { modoFuncionario, funcionarioNome, empresaAtual });
        iniciarModoFuncionario();
        return;
      }
      const { data: novaEmpresa, error: erroCriacao } = await supabaseClient
        .from("empresas")
        .insert({ user_id: session.user.id, nome_empresa: "Minha Empresa", plano: "gratis", precos: { config: VALORES_PADRAO, dadosEmpresa: DADOS_EMPRESA_PADRAO } })
        .select().single();
      if (erroCriacao) throw erroCriacao;
      empresa = novaEmpresa;
    }
    if (!empresa.precos || !empresa.precos.config) {
      empresa.precos = { config: Object.assign({}, VALORES_PADRAO), dadosEmpresa: Object.assign({}, DADOS_EMPRESA_PADRAO) };
    }
    empresa.precos.config = Object.assign({}, VALORES_PADRAO, empresa.precos.config); // contas antigas ganham os preços novos

    empresaAtual = empresa;
    offlineCacheSalvar('sessao_identidade', { modoFuncionario: false, funcionarioNome: null, empresaAtual });
    if (precisaEscolherPlano()) { mostrarGatePlano(); return; }
    document.getElementById("nomeEmpresa").textContent = empresaAtual.nome_empresa;
    document.getElementById("badgePlano").textContent = { completo: "Plano Completo", basico: "Plano Essencial" }[planoEfetivo()] || "Plano Grátis";
    offlineAtualizarIndicador();
    offlineSincronizar();
    mostrarAba("inicio");
  } catch (e) {
    const salvo = await offlineCacheLer('sessao_identidade');
    if (salvo && salvo.empresaAtual) {
      modoFuncionario = salvo.modoFuncionario;
      funcionarioNome = salvo.funcionarioNome;
      empresaAtual = salvo.empresaAtual;
      if (modoFuncionario) {
        iniciarModoFuncionario();
      } else {
        document.getElementById("nomeEmpresa").textContent = empresaAtual.nome_empresa;
        document.getElementById("badgePlano").textContent = { completo: "Plano Completo", basico: "Plano Essencial" }[planoEfetivo()] || "Plano Grátis";
        offlineAtualizarIndicador();
        mostrarAba("inicio");
      }
      return;
    }
    document.getElementById("conteudo").innerHTML = '<div class="card"><p class="msg erro">Não foi possível carregar: ' + e.message + '</p></div>';
  }
}

let funcAbaAtual = 'os';

function iniciarModoFuncionario() {
  document.getElementById("nomeEmpresa").textContent = empresaAtual.nome_empresa;
  document.getElementById("badgePlano").textContent = funcionarioNome + ' · Ajudante';
  offlineAtualizarIndicador();
  offlineSincronizar();

  const tabsEl = document.querySelector('.tabs');
  if (tabsEl) {
    tabsEl.innerHTML = `
      <div class="tab ativa" data-func-tab="os">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_OS}</svg>
        <span>Ordens de Serviço</span>
      </div>
      <div class="tab" data-func-tab="agenda">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
        <span>Agenda</span>
      </div>
      <div class="tab" data-func-tab="sair">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
        <span>Sair</span>
      </div>
    `;
    tabsEl.querySelectorAll('[data-func-tab]').forEach(el => {
      el.addEventListener('click', () => {
        const alvo = el.getAttribute('data-func-tab');
        if (alvo === 'sair') { sair(); return; }
        tabsEl.querySelectorAll('.tab').forEach(t => t.classList.remove('ativa'));
        el.classList.add('ativa');
        funcAbaAtual = alvo;
        renderFuncAba();
      });
    });
  }
  funcAbaAtual = 'os';
  renderFuncAba();
}

function renderFuncAba() {
  if (funcAbaAtual === 'os') renderFuncOsLista();
  else renderFuncAgenda();
}

async function renderFuncOsLista() {
  const conteudo = document.getElementById('conteudo');
  conteudo.innerHTML = '<div class="card"><p class="vazio">Carregando...</p></div>';

  let itens = null, clientesPorId = {}, agendaPorId = {};
  if (navigator.onLine) {
    const { data, error } = await supabaseClient.from('ordens_servico_funcionario')
      .select('*')
      .eq('empresa_id', empresaAtual.id)
      .order('created_at', { ascending: false });
    if (!error) {
      itens = data || [];
      // A view não carrega FK, então busca clientes/agenda à parte e junta aqui
      const idsClientes = [...new Set(itens.map(o => o.cliente_id).filter(Boolean))];
      const idsAgenda = [...new Set(itens.map(o => o.agenda_id).filter(Boolean))];
      const [{ data: clientesData }, { data: agendaData }] = await Promise.all([
        idsClientes.length ? supabaseClient.from('clientes').select('id, nome').in('id', idsClientes) : { data: [] },
        idsAgenda.length ? supabaseClient.from('agenda').select('id, data_hora').in('id', idsAgenda) : { data: [] }
      ]);
      clientesPorId = Object.fromEntries((clientesData || []).map(c => [c.id, c]));
      agendaPorId = Object.fromEntries((agendaData || []).map(a => [a.id, a]));
      offlineCacheSalvar('func_os_lista', itens);
      offlineCacheSalvar('func_clientes_por_id', clientesPorId);
      offlineCacheSalvar('func_agenda_por_id', agendaPorId);
    }
  }
  if (itens === null) {
    itens = await offlineCacheLer('func_os_lista');
    clientesPorId = (await offlineCacheLer('func_clientes_por_id')) || {};
    agendaPorId = (await offlineCacheLer('func_agenda_por_id')) || {};
  }
  if (itens === null) {
    conteudo.innerHTML = `<div class="card"><p class="msg erro">Sem internet e sem nenhuma Ordem de Serviço salva neste aparelho ainda. Conecte uma vez antes de ir a campo.</p></div>`;
    return;
  }

  const statusLabel = { aberta: 'Aberta', em_andamento: 'Em andamento', concluida: 'Concluída' };
  const statusCor = { aberta: 'agendado', em_andamento: 'agendado', concluida: 'concluido' };
  conteudo.innerHTML = `
    <div class="topo" style="margin-bottom:14px;"><h2 style="margin:0;">Ordens de Serviço</h2></div>
    ${(itens || []).length ? itens.map(o => {
      const cliente = clientesPorId[o.cliente_id];
      const compromisso = agendaPorId[o.agenda_id];
      return `
      <div class="card lista-item" style="cursor:pointer; margin-bottom:10px;" data-func-os="${o.id}">
        <div class="info">
          <div class="titulo-item">${esc(cliente ? cliente.nome : 'Cliente')}</div>
          <div class="sub-item">${esc(o.descricao || '')}</div>
          ${compromisso && compromisso.data_hora ? `<div class="sub-item">${new Date(compromisso.data_hora).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</div>` : ''}
          <span class="status-tag status-${statusCor[o.status] || 'agendado'}">${statusLabel[o.status] || o.status}</span>
        </div>
      </div>`;
    }).join('') : '<div class="card"><p class="vazio">Nenhuma Ordem de Serviço.</p></div>'}
  `;
  conteudo.querySelectorAll('[data-func-os]').forEach(el => {
    el.addEventListener('click', () => renderFuncOsDetalhe(el.getAttribute('data-func-os')));
  });
}

async function renderFuncOsDetalhe(osId) {
  const conteudo = document.getElementById('conteudo');
  conteudo.innerHTML = '<div class="card"><p class="vazio">Carregando...</p></div>';

  let os = null, cliente = null;
  if (navigator.onLine) {
    const { data, error } = await supabaseClient.from('ordens_servico_funcionario')
      .select('*')
      .eq('id', osId).maybeSingle();
    if (!error && data) {
      os = data;
      if (os.cliente_id) {
        const { data: dadosCliente } = await supabaseClient.from('clientes').select('nome, telefone, endereco').eq('id', os.cliente_id).maybeSingle();
        cliente = dadosCliente || null;
      }
      offlineCacheSalvar('func_os_detalhe_' + osId, { os, cliente });
    }
  }
  if (!os) {
    const salvo = await offlineCacheLer('func_os_detalhe_' + osId);
    if (salvo) { os = salvo.os; cliente = salvo.cliente; }
  }
  if (!os) { conteudo.innerHTML = `<div class="card"><p class="msg erro">Não foi possível abrir esta OS${navigator.onLine ? '' : ' sem internet (ainda não foi salva neste aparelho)'}.</p></div>`; return; }

  conteudo.innerHTML = `
    <span class="voltar-link" id="funcVoltarLista">← Voltar</span>
    <div class="card">
      <h3>${esc(cliente ? cliente.nome : 'Cliente')}</h3>
      ${cliente && cliente.telefone ? `<p class="sub-item">📞 ${esc(cliente.telefone)}</p>` : ''}
      ${cliente && cliente.endereco ? `<p class="sub-item">📍 ${esc(cliente.endereco)}</p>` : ''}
      <p style="margin-top:10px;">${esc(os.descricao || '')}</p>
      <label style="margin-top:14px;">Status do serviço</label>
      <select id="funcOsStatus">
        <option value="aberta" ${os.status === 'aberta' ? 'selected' : ''}>Aberta</option>
        <option value="em_andamento" ${os.status === 'em_andamento' ? 'selected' : ''}>Em andamento</option>
        <option value="concluida" ${os.status === 'concluida' ? 'selected' : ''}>Concluída</option>
      </select>
      <button class="btn" id="funcSalvarStatusBtn" style="margin-top:10px;">Salvar status</button>
      <div class="msg" id="funcStatusMsg"></div>
    </div>
    ${relatorioFotosHtml()}
  `;
  document.getElementById('funcVoltarLista').addEventListener('click', renderFuncOsLista);
  document.getElementById('funcSalvarStatusBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, () => funcSalvarStatus(os.id, os)));
  ligarEventosRelatorio(os, cliente);
}

async function funcSalvarStatus(osId, osAtual) {
  const msg = document.getElementById('funcStatusMsg');
  const novoStatus = document.getElementById('funcOsStatus').value;
  if (!navigator.onLine) {
    try {
      await offlineFilaAdicionar({ tipo: 'os_status_funcionario', osId, novoStatus });
      const detalhe = await offlineCacheLer('func_os_detalhe_' + osId);
      if (detalhe) { detalhe.os.status = novoStatus; await offlineCacheSalvar('func_os_detalhe_' + osId, detalhe); }
      const lista = await offlineCacheLer('func_os_lista');
      if (lista) await offlineCacheSalvar('func_os_lista', lista.map(o => o.id === osId ? Object.assign({}, o, { status: novoStatus }) : o));
      msg.className = 'msg ok'; msg.textContent = 'Sem internet — salvo neste aparelho. Será enviado assim que a conexão voltar.';
    } catch (e) {
      msg.className = 'msg erro'; msg.textContent = 'Não foi possível salvar offline neste aparelho.';
    }
    return;
  }
  msg.className = 'msg'; msg.textContent = 'Salvando...';

  const { error } = await supabaseClient.rpc('funcionario_atualizar_status_os', { p_os_id: osId, p_novo_status: novoStatus });
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro: ' + error.message; return; }
  msg.className = 'msg ok'; msg.textContent = 'Status atualizado!';
  if (novoStatus === 'concluida') {
    // Mesma sincronização de histórico do fluxo do dono — os equipamentos já devem ter sido
    // selecionados por ele antes; o funcionário só está mudando o status pra concluída.
    const tipoServico = (osAtual && osAtual.contrato_id) ? 'manutencao_preventiva' : 'outro';
    const { data: resultadoSync, error: erroSync } = await supabaseClient.rpc('sincronizar_historico_equipamentos_os', {
      p_os_id: osId,
      p_tipo_servico: tipoServico,
      p_descricao: osAtual ? osAtual.descricao : null
    });
    if (erroSync) console.warn('Erro ao sincronizar histórico de equipamentos:', erroSync);
    else if (resultadoSync) {
      const partes = [];
      if (resultadoSync.equipamentos_criados > 0) partes.push(`${resultadoSync.equipamentos_criados} equipamento(s) cadastrado(s) automaticamente`);
      if (resultadoSync.historico_criado > 0) partes.push(`histórico registrado em ${resultadoSync.historico_criado} equipamento(s)`);
      if (partes.length) mostrarToast(partes.join(' · ') + '.', 'sucesso');
    }
  }
}

async function renderFuncAgenda() {
  const conteudo = document.getElementById('conteudo');
  conteudo.innerHTML = '<div class="card"><p class="vazio">Carregando...</p></div>';
  let itens = null;
  if (navigator.onLine) {
    const { data, error } = await supabaseClient.from('agenda')
      .select('*, clientes(nome)')
      .eq('empresa_id', empresaAtual.id)
      .order('data_hora', { ascending: true });
    if (!error) { itens = data || []; offlineCacheSalvar('func_agenda_lista', itens); }
  }
  if (itens === null) itens = await offlineCacheLer('func_agenda_lista');
  if (itens === null) { conteudo.innerHTML = `<div class="card"><p class="msg erro">Sem internet e sem agenda salva neste aparelho ainda.</p></div>`; return; }
  conteudo.innerHTML = `
    <div class="topo" style="margin-bottom:14px;"><h2 style="margin:0;">Agenda</h2></div>
    ${ajustesSecaoHtml('notificacoes', 'Avisos e notificações', ICONE_SINO, 'chip-ambar', notifCardHtml())}
    ${itens.length ? itens.map(a => `
      <div class="card" style="margin-bottom:10px;">
        <div class="titulo-item">${esc(a.titulo || (a.clientes ? a.clientes.nome : 'Compromisso'))}</div>
        <div class="sub-item">${a.data_hora ? new Date(a.data_hora).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : ''}</div>
        ${a.data_hora ? `<div class="voltar-link" data-func-ics="${esc(a.id)}" style="margin-top:8px; text-align:left;">📅 Adicionar ao calendário do celular</div>` : ''}
      </div>
    `).join('') : '<div class="card"><p class="vazio">Nenhum compromisso.</p></div>'}
  `;
  conteudo.querySelectorAll('[data-func-ics]').forEach(el => el.addEventListener('click', () => {
    agBaixarIcs(itens.find(x => String(x.id) === el.getAttribute('data-func-ics')));
  }));
  ligarTogglesAjustes(conteudo);
  notifLigar(conteudo);
}

function ativarTab(nome) {
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("ativa", t.dataset.tab === nome));
}

document.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => mostrarAba(tab.dataset.tab)));

function mostrarAba(nome) {
  ativarTab(nome);
  const conteudo = document.getElementById("conteudo");
  conteudo.dataset.abaAtual = nome;
  renderTourWidget();

  if (nome === "inicio") { renderInicio(); }
  else if (nome === "avulso") { renderAvulso(); }
  else if (nome === "clientes") { renderClientes(); }
  else if (nome === "agenda") { renderAgenda(); }
  else if (nome === "contrato") {
    if (!temAcessoCompleto()) {
      conteudo.innerHTML = '<div class="card"><h3>Contrato de manutenção</h3><p style="color: var(--cinza-texto); font-size: 14px;">Este recurso faz parte do Plano Completo.</p></div>';
      return;
    }
    renderContrato();
  } else if (nome === "config") {
    const emp = empresaAtual.precos.dadosEmpresa || {};
    conteudo.innerHTML = `
      ${ajustesSecaoHtml('empresa', 'Dados da empresa', ICONE_PREDIO, 'chip-azul', `
        <p style="color: var(--cinza-texto); font-size: 13px; margin-top: -6px;">Esses dados aparecem nos orçamentos e contratos gerados para o cliente.</p>
        <label for="inputNome">Nome da empresa</label>
        <input type="text" id="inputNome" value="${esc(empresaAtual.nome_empresa)}">
        <label>CNPJ</label><input type="text" id="cfgCnpj" placeholder="00.000.000/0000-00" value="${esc(emp.cnpj || '')}">
        <label>Endereço / Cidade</label><input type="text" id="cfgEndereco" placeholder="Bairro, cidade - UF" value="${esc(emp.endereco || '')}">
        <label>Telefone comercial</label><input type="text" id="cfgTelefone" placeholder="(18) 99169-0009" value="${esc(emp.telefone || '')}">
        <label>E-mail comercial</label><input type="text" id="cfgEmail" placeholder="contato@empresa.com" value="${esc(emp.email || '')}">
        <button class="btn" id="salvarDadosEmpresaBtn">Salvar</button>
        <div class="msg" id="msgConfig"></div>
      `, true)}

      ${ajustesSecaoHtml('conta', 'Conta e equipe', ICONE_CADEADO, 'chip-verde', `
        <p class="note" style="margin-top:-4px;">Vincule sua conta Google pra também poder entrar com ela, além do e-mail e senha.</p>
        <div id="statusVinculoGoogle" class="sub-item">Verificando...</div>
        <button class="btn btn-secundario" id="btnVincularGoogle">Vincular conta Google</button>
        <div class="msg" id="msgVinculoGoogle"></div>
        <div style="border-top:1px solid var(--cinza-linha); margin:18px 0 14px;"></div>
        <h4 style="margin:0 0 6px;">Google Agenda</h4>
        ${GOOGLE_AGENDA_HABILITADO ? `
        <p class="note" style="margin-top:-4px;">Conecte pra que cada compromisso criado aqui vire um evento no seu Google Agenda automaticamente — as notificações vêm direto do app do Google, em tempo real.</p>
        <div id="statusGoogleAgenda" class="sub-item">Verificando...</div>
        <button class="btn btn-secundario" id="btnConectarGoogleAgenda">Conectar Google Agenda</button>
        <div class="msg" id="msgGoogleAgenda"></div>
        ` : `
        <p class="note" style="margin-top:-4px;">Sincronização automática com o Google Agenda — <b>em breve</b>.</p>
        `}
        <div style="border-top:1px solid var(--cinza-linha); margin:18px 0 14px;"></div>
        <h4 style="margin:0 0 8px;">Equipe</h4>
        ${temAcessoCompleto() ? `
        <p class="note" style="margin-top:-4px;">Crie logins pra seus ajudantes de campo. Eles só enxergam Ordens de Serviço e Agenda — sem ver valores, sem poder excluir nada.</p>
        <div id="listaFuncionarios"><p class="vazio">Carregando...</p></div>
        <div style="border-top:1px solid var(--cinza-linha); margin:16px 0 14px;"></div>
        <h4 style="margin:0 0 8px;">Adicionar novo ajudante</h4>
        <label>Nome</label>
        <input type="text" id="novoFuncNome" placeholder="Nome do ajudante">
        <label>E-mail de login</label>
        <input type="text" id="novoFuncEmail" placeholder="email@exemplo.com">
        <label>Senha inicial</label>
        <input type="text" id="novoFuncSenha" placeholder="Mínimo 6 caracteres">
        <button class="btn btn-secundario" id="btnCriarFuncionario" style="margin-top:10px;">Criar acesso</button>
        <div class="msg" id="msgFuncionario"></div>
        ` : `
        <p class="note" style="margin-top:-4px;">Crie logins pra seus ajudantes de campo, com acesso limitado a Ordens de Serviço e Agenda. Recurso exclusivo do Plano Completo.</p>
        <span class="badge-plano">Plano Completo</span>
        `}
        <button class="btn btn-secundario" onclick="sair()" style="color:var(--erro); border-color:var(--erro); margin-top:16px;">Sair da conta</button>
      `)}

      ${ajustesSecaoHtml('assinatura', 'Assinatura e cobrança', ICONE_MOEDA, 'chip-ambar', `
        <div id="statusAssinatura"><p class="vazio">Carregando...</p></div>
        <div style="border-top:1px solid var(--cinza-linha); margin:18px 0 14px;"></div>
        <h4 style="margin:0 0 6px;">Cobrança de clientes (PIX)</h4>
        ${temAcessoCompleto() ? `
        <p class="note" style="margin-top:-4px;">Cadastre sua própria chave de API do Asaas pra gerar cobranças PIX pros seus clientes direto pelas Ordens de Serviço. O dinheiro cai na sua conta Asaas, não passa pelo Cosmos Clima.</p>
        <label>Chave de API do Asaas (Integrações → Chaves de API, no seu painel Asaas)</label>
        <input type="password" id="cfgAsaasKeyCliente" placeholder="$aact_..." value="${esc(empresaAtual.asaas_api_key_cliente || '')}">
        <button class="btn btn-secundario" id="btnSalvarAsaasKeyCliente" style="margin-top:10px;">Salvar chave</button>
        <div class="msg" id="msgAsaasKeyCliente"></div>
        ` : `
        <p class="note" style="margin-top:-4px;">Gere cobranças PIX pros seus clientes direto pelas Ordens de Serviço. Recurso exclusivo do Plano Completo.</p>
        <span class="badge-plano">Plano Completo</span>
        `}
      `)}

      ${ajustesSecaoHtml('indicacao', 'Indique um amigo', ICONE_CORACAO, 'chip-verde', `
        <p class="note" style="margin-top:-4px;">Conhece outro profissional de climatização que também vive apagando incêndio com caderninho e agenda no WhatsApp? Manda o Cosmos Clima pra ele — quanto mais gente da área usando, melhor a gente consegue deixar isso pra todo mundo.</p>
        <button class="btn btn-secundario" id="btnCompartilharWhatsapp">Compartilhar no WhatsApp</button>
        <button class="btn btn-secundario" id="btnCopiarLinkIndicacao" style="margin-top:8px;">Copiar link</button>
        <div class="msg" id="msgIndicacao"></div>
      `)}

      ${ajustesSecaoHtml('notificacoes', 'Notificações', ICONE_SINO, 'chip-ambar', notifCardHtml())}

      ${ajustesSecaoHtml('backup', 'Dados e backup', ICONE_DOWNLOAD, 'chip-azul', `
        <p class="note" style="margin-top:-4px;">Seus dados e os dos seus clientes são seus — baixe uma cópia sempre que quiser, pra guardar ou levar pra outro lugar.</p>
        <button class="btn btn-secundario" id="btnBackupCompleto">Baixar backup completo (JSON)</button>
        <div style="display:flex; gap:8px; margin-top:10px; flex-wrap:wrap;">
          <button class="btn btn-secundario" id="btnExportarClientes" style="flex:1; min-width:150px;">Exportar clientes (CSV)</button>
          <button class="btn btn-secundario" id="btnExportarOS" style="flex:1; min-width:150px;">Exportar OS (CSV)</button>
        </div>
        <div class="msg" id="msgBackup"></div>
      `)}

      ${ajustesSecaoHtml('preferencias', 'Preferências', ICONE_SLIDERS, 'chip-verde', `
        <div class="checkbox-row" style="margin-top:0;">
          <input type="checkbox" id="chkTemaEscuro">
          <label>Tema escuro</label>
        </div>
      `)}

      ${ajustesSecaoHtml('ajuda', 'Ajuda', ICONE_LIVRO, 'chip-ambar', `
        <a href="tutorial.html" target="_blank" class="btn btn-secundario" style="text-decoration:none; display:block; text-align:center;">📘 Como usar o Cosmos Clima</a>
      `)}

      <p class="versao-app">Cosmos Clima ${esc(VERSAO_APP)}</p>
    `;
    carregarStatusGoogle();
    renderStatusAssinatura();
    document.getElementById('btnVincularGoogle').addEventListener('click', vincularGoogle);
    document.getElementById('salvarDadosEmpresaBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, salvarDadosEmpresa));
    document.getElementById('btnConectarGoogleAgenda')?.addEventListener('click', conectarGoogleAgenda);
    document.getElementById('chkTemaEscuro').checked = localStorage.getItem(TEMA_ESCURO_KEY) === '1';
    document.getElementById('chkTemaEscuro').addEventListener('change', (e) => aplicarTema(e.target.checked));
    document.getElementById('btnSalvarAsaasKeyCliente')?.addEventListener('click', salvarAsaasKeyCliente);
    document.getElementById('btnBackupCompleto').addEventListener('click', baixarBackupCompleto);
    document.getElementById('btnExportarClientes').addEventListener('click', exportarClientesCsv);
    document.getElementById('btnExportarOS').addEventListener('click', exportarOsCsv);
    document.getElementById('btnCriarFuncionario')?.addEventListener('click', criarFuncionario);
    document.getElementById('btnCompartilharWhatsapp')?.addEventListener('click', compartilharIndicacaoWhatsapp);
    document.getElementById('btnCopiarLinkIndicacao')?.addEventListener('click', copiarLinkIndicacao);
    if (temAcessoCompleto()) carregarListaFuncionarios();
    ligarTogglesAjustes(conteudo);
    notifLigar(conteudo);
  }
}

/* ===================== NOTIFICAÇÕES (push + e-mail da manhã) E CALENDÁRIO DO CELULAR ===================== */

const ICONE_SINO = '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>';
const NOTIF_PADRAO = { push_ativo: false, push_antecedencia_min: 60, email_ativo: false, email_hora: 7 };
let notifPrefs = null;
let notifEmailUsuario = '';

function notifEhIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
function notifEhInstalado() { return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }

// 'ok' | 'ios-instalar' | 'nao-suportado' | 'bloqueado'
function notifStatusPush() {
  if (notifEhIOS() && !notifEhInstalado()) return 'ios-instalar';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'nao-suportado';
  if (Notification.permission === 'denied') return 'bloqueado';
  return 'ok';
}

function notifBase64ParaBytes(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4);
  const bin = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...bin].map(c => c.charCodeAt(0)));
}

async function notifUsuarioId() {
  const { data: { session } } = await supabaseClient.auth.getSession();
  notifEmailUsuario = (session && session.user && session.user.email) || '';
  return session ? session.user.id : null;
}

async function notifCarregarPrefs() {
  const uid = await notifUsuarioId();
  if (!uid) { notifPrefs = Object.assign({}, NOTIF_PADRAO); return notifPrefs; }
  const { data } = await supabaseClient.from('notificacao_prefs').select('*').eq('user_id', uid).maybeSingle();
  notifPrefs = Object.assign({}, NOTIF_PADRAO, data || {});
  return notifPrefs;
}

async function notifSalvarPrefs(parcial) {
  const uid = await notifUsuarioId();
  if (!uid) throw new Error('Sessão expirada. Entre de novo.');
  const novo = Object.assign({}, notifPrefs || NOTIF_PADRAO, parcial);
  const { error } = await supabaseClient.from('notificacao_prefs').upsert({
    user_id: uid, empresa_id: String(empresaAtual.id),
    push_ativo: novo.push_ativo, push_antecedencia_min: novo.push_antecedencia_min,
    email_ativo: novo.email_ativo, email_hora: novo.email_hora,
    updated_at: new Date().toISOString()
  }, { onConflict: 'user_id' });
  if (error) throw error;
  notifPrefs = novo;
}

async function notifAtivarPush() {
  const permissao = await Notification.requestPermission();
  if (permissao !== 'granted') throw new Error('A permissão de notificações não foi concedida.');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: notifBase64ParaBytes(VAPID_PUBLIC_KEY) });
  const j = sub.toJSON();
  const uid = await notifUsuarioId();
  const { error } = await supabaseClient.from('push_subscriptions').upsert({
    user_id: uid, empresa_id: String(empresaAtual.id), endpoint: j.endpoint,
    p256dh: j.keys.p256dh, auth: j.keys.auth, user_agent: navigator.userAgent.slice(0, 200)
  }, { onConflict: 'endpoint' });
  if (error) throw error;
  await notifSalvarPrefs({ push_ativo: true });
}

async function notifDesativarPush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await supabaseClient.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
      await sub.unsubscribe();
    }
  } catch (e) { console.warn('Falha ao remover inscrição push:', e); }
  await notifSalvarPrefs({ push_ativo: false });
}

function notifCardHtml() {
  return `
    <div class="checkbox-row" style="margin-top:0;">
      <input type="checkbox" id="chkNotifPush">
      <label>Avisar no celular antes dos compromissos</label>
    </div>
    <div id="notifPushDica" class="note" style="margin:4px 0 10px;"></div>
    <div id="notifPushOpcoes" class="hidden">
      <label>Avisar com antecedência de</label>
      <select id="selNotifAntec">
        <option value="15">15 minutos</option>
        <option value="30">30 minutos</option>
        <option value="60">1 hora</option>
        <option value="120">2 horas</option>
      </select>
      <button class="btn btn-secundario" id="btnNotifTestePush" style="margin-top:8px;">Enviar notificação de teste</button>
    </div>

    <div class="checkbox-row" style="margin-top:18px;">
      <input type="checkbox" id="chkNotifEmail">
      <label>Receber por e-mail os compromissos do dia</label>
    </div>
    <div id="notifEmailOpcoes" class="hidden">
      <label>Enviar às</label>
      <select id="selNotifHora">
        ${[5, 6, 7, 8, 9, 10].map(h => `<option value="${h}">${h}h da manhã</option>`).join('')}
      </select>
      <p class="note" id="notifEmailDestino" style="margin:6px 0 0;"></p>
      <button class="btn btn-secundario" id="btnNotifTesteEmail" style="margin-top:8px;">Enviar e-mail de teste</button>
    </div>
    <p class="note" style="margin-top:14px;">O e-mail só é enviado nos dias em que há compromissos. Você também pode adicionar cada compromisso ao calendário do celular, pelo botão dentro dele.</p>
    <div class="msg" id="msgNotif"></div>
  `;
}

function notifDicaPush(status) {
  if (status === 'ios-instalar') return '<b>iPhone:</b> pra receber avisos, instale o app primeiro. No Safari, toque em Compartilhar (□↑) → <b>Adicionar à Tela de Início</b>, abra o app por esse ícone e volte aqui. (Precisa do iOS 16.4 ou mais novo.)';
  if (status === 'nao-suportado') return 'Este aparelho ou navegador não suporta notificações. No iPhone, é preciso o iOS 16.4+ com o app instalado na Tela de Início. No Android, use o Chrome.';
  if (status === 'bloqueado') return 'As notificações estão bloqueadas pra este app. Libere nas configurações do navegador (cadeado ao lado do endereço → Notificações → Permitir) e volte aqui.';
  return 'Um aviso chega no celular mesmo com o app fechado.';
}

async function notifLigar(container) {
  const chkPush = container.querySelector('#chkNotifPush');
  const chkEmail = container.querySelector('#chkNotifEmail');
  if (!chkPush || !chkEmail) return;
  const msg = container.querySelector('#msgNotif');
  const aviso = (texto, ok) => { msg.className = 'msg ' + (ok ? 'ok' : 'erro'); msg.textContent = texto; };
  const status = notifStatusPush();

  await notifCarregarPrefs();

  // Confere se este aparelho realmente tem inscrição ativa (o aviso pode ter sido desligado no sistema)
  let inscritoAqui = false;
  if (status === 'ok') {
    try { inscritoAqui = !!(await (await navigator.serviceWorker.ready).pushManager.getSubscription()); } catch (e) { /* segue sem inscrição */ }
  }
  const pushLigado = notifPrefs.push_ativo && inscritoAqui && status === 'ok' && Notification.permission === 'granted';

  chkPush.checked = pushLigado;
  chkPush.disabled = status !== 'ok';
  container.querySelector('#notifPushDica').innerHTML = notifDicaPush(status);
  container.querySelector('#notifPushOpcoes').classList.toggle('hidden', !pushLigado);
  container.querySelector('#selNotifAntec').value = String(notifPrefs.push_antecedencia_min);

  chkEmail.checked = !!notifPrefs.email_ativo;
  container.querySelector('#notifEmailOpcoes').classList.toggle('hidden', !notifPrefs.email_ativo);
  container.querySelector('#selNotifHora').value = String(notifPrefs.email_hora);
  container.querySelector('#notifEmailDestino').textContent = notifEmailUsuario ? 'Vai para: ' + notifEmailUsuario : '';

  chkPush.addEventListener('change', async () => {
    chkPush.disabled = true;
    try {
      if (chkPush.checked) { await notifAtivarPush(); aviso('Notificações ativadas neste aparelho.', true); }
      else { await notifDesativarPush(); aviso('Notificações desativadas.', true); }
      container.querySelector('#notifPushOpcoes').classList.toggle('hidden', !chkPush.checked);
    } catch (e) {
      chkPush.checked = !chkPush.checked;
      aviso(e.message || 'Não foi possível alterar as notificações.', false);
    }
    chkPush.disabled = false;
  });
  container.querySelector('#selNotifAntec').addEventListener('change', async (e) => {
    try { await notifSalvarPrefs({ push_antecedencia_min: parseInt(e.target.value, 10) }); aviso('Salvo.', true); }
    catch (err) { aviso('Erro ao salvar.', false); }
  });
  chkEmail.addEventListener('change', async () => {
    try {
      await notifSalvarPrefs({ email_ativo: chkEmail.checked });
      container.querySelector('#notifEmailOpcoes').classList.toggle('hidden', !chkEmail.checked);
      aviso(chkEmail.checked ? 'Resumo por e-mail ativado.' : 'Resumo por e-mail desativado.', true);
    } catch (err) { chkEmail.checked = !chkEmail.checked; aviso('Erro ao salvar.', false); }
  });
  container.querySelector('#selNotifHora').addEventListener('change', async (e) => {
    try { await notifSalvarPrefs({ email_hora: parseInt(e.target.value, 10) }); aviso('Salvo.', true); }
    catch (err) { aviso('Erro ao salvar.', false); }
  });
  const testar = async (botao, tipo) => {
    botao.disabled = true;
    try {
      const { data, error } = await supabaseClient.functions.invoke('enviar-notificacoes', { body: { teste: tipo } });
      let detalhe = '';
      if (error && error.context && typeof error.context.json === 'function') { try { detalhe = (await error.context.json()).erro || ''; } catch (e2) { /* sem detalhe */ } }
      if (error || !data || !data.ok) throw new Error(detalhe || (data && data.erro) || 'Falha no envio. Confira se a função foi publicada.');
      aviso(tipo === 'push' ? 'Teste enviado! Deve chegar em instantes.' : 'E-mail de teste enviado! Veja sua caixa de entrada (e o spam).', true);
    } catch (e) { aviso(e.message, false); }
    botao.disabled = false;
  };
  container.querySelector('#btnNotifTestePush').addEventListener('click', (e) => testar(e.currentTarget, 'push'));
  container.querySelector('#btnNotifTesteEmail').addEventListener('click', (e) => testar(e.currentTarget, 'email'));
}

/* ---- Adicionar compromisso ao calendário do celular (.ics) ---- */
function icsEscapar(t) { return String(t || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); }
function icsData(d) { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); }

function agBaixarIcs(ag) {
  if (!ag || !ag.data_hora) return;
  const ini = new Date(ag.data_hora);
  const fim = new Date(ini.getTime() + 60 * 60000); // duração padrão de 1 hora
  const titulo = ag.titulo || (ag.clientes && ag.clientes.nome) || agTipoLabel(ag.tipo) || 'Compromisso';
  const desc = [ag.clientes && ag.clientes.nome ? 'Cliente: ' + ag.clientes.nome : '', ag.tipo ? agTipoLabel(ag.tipo) : '', ag.observacoes || ''].filter(Boolean).join('\n');
  const linhas = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Cosmos Clima//PT-BR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    'UID:' + ag.id + '@cosmosclima',
    'DTSTAMP:' + icsData(new Date()),
    'DTSTART:' + icsData(ini),
    'DTEND:' + icsData(fim),
    'SUMMARY:' + icsEscapar(titulo),
    desc ? 'DESCRIPTION:' + icsEscapar(desc) : '',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEscapar(titulo), 'TRIGGER:-PT60M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'
  ].filter(Boolean);
  const blob = new Blob([linhas.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'compromisso.ics';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  mostrarToast('Abra o arquivo baixado para adicionar ao calendário.', 'sucesso');
}

function ajustesSecaoHtml(id, titulo, iconeSvg, corChip, conteudoHtml, aberta) {
  return `
    <div class="ajustes-secao ${aberta ? 'aberto' : ''}" data-ajustes-secao="${id}">
      <div class="ajustes-secao-cabecalho" data-ajustes-toggle="${id}">
        <div class="card-icon-chip ${corChip}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${iconeSvg}</svg></div>
        <h3 style="margin:0; flex:1;">${titulo}</h3>
        <svg class="ajustes-secao-seta" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
      </div>
      <div class="ajustes-secao-corpo ${aberta ? '' : 'hidden'}">${conteudoHtml}</div>
    </div>`;
}

function ligarTogglesAjustes(container) {
  container.querySelectorAll('[data-ajustes-toggle]').forEach(el => {
    el.addEventListener('click', () => {
      const secao = el.closest('[data-ajustes-secao]');
      secao.classList.toggle('aberto');
      secao.querySelector('.ajustes-secao-corpo').classList.toggle('hidden');
    });
  });
}

function baixarArquivo(nomeArquivo, conteudo, tipo) {
  const blob = new Blob([conteudo], { type: tipo });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nomeArquivo;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function paraCsv(linhas, colunas) {
  const escapeCsv = (v) => {
    const s = (v === null || v === undefined) ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const cabecalho = colunas.map(c => escapeCsv(c.titulo)).join(',');
  const corpo = linhas.map(l => colunas.map(c => escapeCsv(c.valor ? c.valor(l) : l[c.chave])).join(',')).join('\n');
  return cabecalho + '\n' + corpo;
}

async function baixarBackupCompleto() {
  const msg = document.getElementById('msgBackup');
  msg.className = 'msg'; msg.textContent = 'Gerando backup...';
  try {
    const [clientes, os, orcamentos, contratos, agenda, equipamentos, equipHistorico] = await Promise.all([
      supabaseClient.from('clientes').select('*').eq('empresa_id', empresaAtual.id),
      supabaseClient.from('ordens_servico').select('*').eq('empresa_id', empresaAtual.id),
      supabaseClient.from('orcamentos').select('*').eq('empresa_id', empresaAtual.id),
      supabaseClient.from('contratos').select('*').eq('empresa_id', empresaAtual.id),
      supabaseClient.from('agenda').select('*').eq('empresa_id', empresaAtual.id),
      supabaseClient.from('equipamentos').select('*').eq('empresa_id', empresaAtual.id),
      supabaseClient.from('equipamento_historico').select('*').eq('empresa_id', empresaAtual.id)
    ]);
    const despesasBackup = await supabaseClient.from('despesas').select('*').eq('empresa_id', empresaAtual.id);
    const falhas = [clientes, os, orcamentos, contratos, agenda, equipamentos, equipHistorico].filter(r => r.error);
    if (falhas.length) throw new Error(falhas[0].error.message);
    const backup = {
      geradoEm: new Date().toISOString(),
      empresa: empresaAtual.nome_empresa,
      clientes: clientes.data || [],
      ordens_servico: os.data || [],
      orcamentos: orcamentos.data || [],
      contratos: contratos.data || [],
      agenda: agenda.data || [],
      equipamentos: equipamentos.data || [],
      equipamento_historico: equipHistorico.data || [],
      despesas: despesasBackup.error ? [] : (despesasBackup.data || [])
    };
    baixarArquivo(`backup-cosmos-clima-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(backup, null, 2), 'application/json');
    msg.className = 'msg ok'; msg.textContent = 'Download iniciado!';
  } catch (e) {
    msg.className = 'msg erro'; msg.textContent = 'Erro ao gerar backup: ' + e.message;
  }
}

async function exportarClientesCsv() {
  const msg = document.getElementById('msgBackup');
  msg.className = 'msg'; msg.textContent = 'Gerando...';
  const { data, error } = await supabaseClient.from('clientes').select('*').eq('empresa_id', empresaAtual.id).order('nome');
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao buscar clientes.'; return; }
  const csv = paraCsv(data || [], [
    { titulo: 'Nome', chave: 'nome' },
    { titulo: 'Telefone', chave: 'telefone' },
    { titulo: 'E-mail', chave: 'email' },
    { titulo: 'Endereço', chave: 'endereco' },
    { titulo: 'CPF/CNPJ', chave: 'cpf_cnpj' },
    { titulo: 'Intervalo de retorno (dias)', chave: 'intervalo_retorno_dias' },
    { titulo: 'Cadastrado em', valor: c => c.created_at ? new Date(c.created_at).toLocaleDateString('pt-BR') : '' }
  ]);
  baixarArquivo(`clientes-${new Date().toISOString().slice(0, 10)}.csv`, '\uFEFF' + csv, 'text/csv;charset=utf-8;');
  msg.className = 'msg ok'; msg.textContent = 'Download iniciado!';
}

async function exportarOsCsv() {
  const msg = document.getElementById('msgBackup');
  msg.className = 'msg'; msg.textContent = 'Gerando...';
  const { data, error } = await supabaseClient.from('ordens_servico').select('*, clientes(nome)').eq('empresa_id', empresaAtual.id).order('created_at', { ascending: false });
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao buscar ordens de serviço.'; return; }
  const csv = paraCsv(data || [], [
    { titulo: 'Cliente', valor: o => o.clientes ? o.clientes.nome : '' },
    { titulo: 'Descrição', chave: 'descricao' },
    { titulo: 'Valor', chave: 'valor' },
    { titulo: 'Status', chave: 'status' },
    { titulo: 'Pago', valor: o => o.pago ? 'Sim' : 'Não' },
    { titulo: 'Forma de pagamento', chave: 'forma_pagamento' },
    { titulo: 'Data de pagamento', valor: o => o.data_pagamento ? new Date(o.data_pagamento).toLocaleDateString('pt-BR') : '' },
    { titulo: 'Criada em', valor: o => o.created_at ? new Date(o.created_at).toLocaleDateString('pt-BR') : '' }
  ]);
  baixarArquivo(`ordens-de-servico-${new Date().toISOString().slice(0, 10)}.csv`, '\uFEFF' + csv, 'text/csv;charset=utf-8;');
  msg.className = 'msg ok'; msg.textContent = 'Download iniciado!';
}

async function carregarListaFuncionarios() {
  const el = document.getElementById('listaFuncionarios');
  if (!el) return;
  const { data, error } = await supabaseClient.from('funcionarios').select('*').eq('empresa_id', empresaAtual.id).order('created_at');
  if (error) { el.innerHTML = `<p class="msg erro">Erro ao carregar.</p>`; return; }
  const itens = data || [];
  el.innerHTML = itens.length ? itens.map(f => `
    <div class="lista-item" style="display:flex; justify-content:space-between; align-items:center;">
      <div class="info">
        <div class="titulo-item">${esc(f.nome)}</div>
        <span class="status-tag status-${f.ativo ? 'concluido' : 'cancelado'}">${f.ativo ? 'Ativo' : 'Inativo'}</span>
      </div>
      <button class="icon-btn" data-toggle-func="${f.id}" data-ativo="${f.ativo}" title="${f.ativo ? 'Desativar' : 'Reativar'}">
        ${f.ativo
          ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.9" y1="4.9" x2="19.1" y2="19.1"/></svg>'
          : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'}
      </button>
    </div>
  `).join('') : '<p class="vazio">Nenhum ajudante cadastrado ainda.</p>';
  el.querySelectorAll('[data-toggle-func]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-toggle-func');
      const ativoAtual = btn.getAttribute('data-ativo') === 'true';
      await supabaseClient.from('funcionarios').update({ ativo: !ativoAtual }).eq('id', id);
      carregarListaFuncionarios();
    });
  });
}

async function criarFuncionario() {
  const msg = document.getElementById('msgFuncionario');
  const nome = document.getElementById('novoFuncNome').value.trim();
  const email = document.getElementById('novoFuncEmail').value.trim();
  const senha = document.getElementById('novoFuncSenha').value;
  if (!nome || !email || !senha) { msg.className = 'msg erro'; msg.textContent = 'Preencha nome, e-mail e senha.'; return; }
  msg.className = 'msg'; msg.textContent = 'Criando acesso...';
  try {
    const { data, error } = await supabaseClient.functions.invoke('criar-funcionario', { body: { nome, email, senha } });
    if (error) {
      let corpo = null;
      try { corpo = await error.context?.json(); } catch (_) { /* corpo não era JSON */ }
      msg.className = 'msg erro'; msg.textContent = 'Erro: ' + (corpo?.error || error.message);
      return;
    }
    if (data?.error) { msg.className = 'msg erro'; msg.textContent = 'Erro: ' + data.error; return; }
    msg.className = 'msg ok'; msg.textContent = `Acesso criado! Repasse o e-mail e a senha pro(a) ${nome}.`;
    document.getElementById('novoFuncNome').value = '';
    document.getElementById('novoFuncEmail').value = '';
    document.getElementById('novoFuncSenha').value = '';
    carregarListaFuncionarios();
  } catch (e) {
    msg.className = 'msg erro'; msg.textContent = 'Erro de conexão: ' + e.message;
  }
}

const LINK_INDICACAO = 'https://app.estelarbrasil.com.br/landing.html';

function compartilharIndicacaoWhatsapp() {
  const texto = `Ei! Uso um sistema chamado Cosmos Clima pra organizar orçamento, agenda e financeiro da minha empresa de climatização — resolveu muita dor de cabeça aqui. Dá uma olhada: ${LINK_INDICACAO}`;
  window.open(`https://wa.me/?text=${encodeURIComponent(texto)}`, '_blank');
}

function copiarLinkIndicacao() {
  const msg = document.getElementById('msgIndicacao');
  const ta = document.createElement('textarea');
  ta.value = LINK_INDICACAO;
  document.body.appendChild(ta); ta.select();
  try { navigator.clipboard.writeText(ta.value); } catch (e) { try { document.execCommand('copy'); } catch (e2) {} }
  document.body.removeChild(ta);
  msg.className = 'msg ok'; msg.textContent = 'Link copiado!';
}

async function salvarAsaasKeyCliente() {
  const msg = document.getElementById('msgAsaasKeyCliente');
  const chave = document.getElementById('cfgAsaasKeyCliente').value.trim();
  const { error } = await supabaseClient.from('empresas').update({ asaas_api_key_cliente: chave || null }).eq('id', empresaAtual.id);
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar.'; return; }
  empresaAtual.asaas_api_key_cliente = chave || null;
  msg.className = 'msg ok'; msg.textContent = 'Salvo!';
}

async function carregarStatusGoogle() {
  const { data: { user } } = await supabaseClient.auth.getUser();
  const jaVinculado = !!(user && user.identities && user.identities.some(i => i.provider === 'google'));
  const statusEl = document.getElementById('statusVinculoGoogle');
  const btnEl = document.getElementById('btnVincularGoogle');
  if (!statusEl || !btnEl) return;
  if (jaVinculado) {
    statusEl.innerHTML = '<span class="status-tag status-concluido">Conta Google já vinculada</span>';
    btnEl.classList.add('hidden');
  } else {
    statusEl.textContent = 'Nenhuma conta Google vinculada ainda.';
    btnEl.classList.remove('hidden');
  }

  const statusAgendaEl = document.getElementById('statusGoogleAgenda');
  const btnAgendaEl = document.getElementById('btnConectarGoogleAgenda');
  if (statusAgendaEl && btnAgendaEl) {
    if (empresaAtual.google_calendar_refresh_token) {
      statusAgendaEl.innerHTML = '<span class="status-tag status-concluido">Google Agenda conectado</span>';
      btnAgendaEl.textContent = 'Reconectar Google Agenda';
    } else {
      statusAgendaEl.textContent = 'Ainda não conectado.';
      btnAgendaEl.textContent = 'Conectar Google Agenda';
    }
  }
}

async function vincularGoogle() {
  const msg = document.getElementById('msgVinculoGoogle');
  msg.className = 'msg'; msg.textContent = 'Redirecionando para o Google...';
  const { error } = await supabaseClient.auth.linkIdentity({
    provider: 'google',
    options: { redirectTo: window.location.origin + '/painel.html' }
  });
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao vincular: ' + error.message; }
}

async function conectarGoogleAgenda() {
  const msg = document.getElementById('msgGoogleAgenda');
  msg.className = 'msg'; msg.textContent = 'Redirecionando para o Google...';
  const opcoes = {
    provider: 'google',
    options: {
      redirectTo: window.location.origin + '/painel.html',
      scopes: 'https://www.googleapis.com/auth/calendar.events',
      queryParams: { access_type: 'offline', prompt: 'consent' }
    }
  };
  let { error } = await supabaseClient.auth.linkIdentity(opcoes);
  if (error && /already linked|identity.*exists/i.test(error.message)) {
    // Já tinha a conta Google vinculada (só pra login, sem acesso à agenda) —
    // desvincula e vincula de novo, dessa vez já pedindo a permissão de agenda.
    await supabaseClient.auth.unlinkIdentity({ provider: 'google' }).catch(() => {});
    const retry = await supabaseClient.auth.linkIdentity(opcoes);
    error = retry.error;
  }
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao conectar: ' + error.message; }
}


async function salvarDadosEmpresa() {
  const novoNome = document.getElementById("inputNome").value.trim();
  const msgEl = document.getElementById("msgConfig");
  if (!novoNome) { msgEl.className = "msg erro"; msgEl.textContent = "Digite um nome válido."; marcarCampoInvalido(document.getElementById('inputNome')); return; }
  const dadosEmpresa = {
    cnpj: document.getElementById('cfgCnpj').value.trim(),
    endereco: document.getElementById('cfgEndereco').value.trim(),
    telefone: document.getElementById('cfgTelefone').value.trim(),
    email: document.getElementById('cfgEmail').value.trim()
  };
  const novosPrecos = Object.assign({}, empresaAtual.precos, { dadosEmpresa });
  const { error } = await supabaseClient.from("empresas").update({ nome_empresa: novoNome, precos: novosPrecos }).eq("id", empresaAtual.id);
  if (error) { msgEl.className = "msg erro"; msgEl.textContent = "Erro ao salvar."; return; }
  empresaAtual.nome_empresa = novoNome;
  empresaAtual.precos = novosPrecos;
  document.getElementById("nomeEmpresa").textContent = novoNome;
  msgEl.className = "msg ok"; msgEl.textContent = "Salvo!";
  avancarTour('empresa');
}

/* ===================== INÍCIO (DASHBOARD) ===================== */

// Aparece no rodapé da aba Ajustes — ajuda a confirmar se um aparelho já pegou a última
// atualização. Suba isso junto com o CACHE_NOME lá no sw.js sempre que publicar uma mudança.
const VERSAO_APP = '2026.12.17.6';
window.__versaoApp = VERSAO_APP;

const FINANCEIRO_OCULTO_KEY = 'estelar_financeiro_oculto';
const ONBOARDING_COLAPSADO_KEY = 'estelar_onboarding_colapsado';

/* ===================== TOUR GUIADO ===================== */
const TOUR_ATIVO_KEY = 'estelar_tour_ativo';
const TOUR_PASSO_KEY = 'estelar_tour_passo';
const TOUR_OFERECIDO_KEY = 'estelar_tour_oferecido';
// Textos espelham os mesmos 4 passos do checklist "Primeiros passos" (onboardingChecklistHtml).
// A ordem/quantidade tem que bater com o array passosOnboarding em renderInicio().
const TOUR_PASSOS = [
  { chave: 'empresa', titulo: 'Complete os dados da sua empresa', descricao: 'Nome, telefone e endereço aparecem nos orçamentos e contratos enviados ao cliente.', aba: 'config' },
  { chave: 'cliente', titulo: 'Cadastre seu primeiro cliente', descricao: 'É a partir dele que você gera orçamentos, contratos e agenda visitas.', aba: 'clientes' },
  { chave: 'orcamento', titulo: 'Gere um orçamento ou contrato', descricao: 'Monte uma proposta e envie direto pelo WhatsApp ou em PDF.', aba: 'avulso' },
  { chave: 'os', titulo: 'Crie sua primeira Ordem de Serviço', descricao: 'Acompanhe o serviço do agendamento até o pagamento.', aba: null }
];

let tourMinimizado = false;
function tourAtivo() { return localStorage.getItem(TOUR_ATIVO_KEY) === '1'; }
function tourPassoAtual() { return parseInt(localStorage.getItem(TOUR_PASSO_KEY) || '0', 10); }

function iniciarTourNoPasso(idx) {
  localStorage.setItem(TOUR_ATIVO_KEY, '1');
  localStorage.setItem(TOUR_PASSO_KEY, String(idx));
  localStorage.setItem(TOUR_OFERECIDO_KEY, '1');
  const passo = TOUR_PASSOS[idx];
  tourMinimizado = true; // já vai pra tela do passo com o aviso recolhido, sem cobrir os campos
  if (passo) { if (passo.aba) mostrarAba(passo.aba); else irParaNovaOS(); }
  renderTourWidget();
}

function pularTour() {
  localStorage.setItem(TOUR_ATIVO_KEY, '0');
  localStorage.setItem(TOUR_OFERECIDO_KEY, '1');
  renderTourWidget();
  mostrarToast('Tour ignorado. Pra retomar, use "Fazer tour guiado" em Primeiros passos.', 'sucesso');
}

function avancarTour(chave) {
  if (!tourAtivo()) return;
  const idx = tourPassoAtual();
  const atual = TOUR_PASSOS[idx];
  if (!atual || atual.chave !== chave) return;
  const proximo = idx + 1;
  localStorage.setItem(TOUR_PASSO_KEY, String(proximo));
  tourMinimizado = false; // abre o aviso expandido pra mostrar a comemoração e o próximo passo
  renderTourWidget(true);
  if (proximo >= TOUR_PASSOS.length) {
    setTimeout(() => { localStorage.setItem(TOUR_ATIVO_KEY, '0'); renderTourWidget(); }, 4000);
  }
}

function renderTourWidget(comemorar) {
  const el = document.getElementById('tourGuiado');
  if (!el) return;
  if (!tourAtivo()) { el.style.display = 'none'; el.innerHTML = ''; document.body.classList.remove('tour-aberto', 'tour-recolhido'); return; }
  const idx = tourPassoAtual();
  document.body.classList.toggle('tour-aberto', !tourMinimizado || idx >= TOUR_PASSOS.length);
  document.body.classList.toggle('tour-recolhido', tourMinimizado && idx < TOUR_PASSOS.length);
  if (idx >= TOUR_PASSOS.length) {
    el.classList.remove('recolhido');
    el.style.display = 'block';
    el.innerHTML = `<div class="tour-comemora">🎉 Tour concluído! Seu Cosmos Clima já está pronto pra rodar de verdade.</div>`;
    return;
  }
  const passo = TOUR_PASSOS[idx];
  el.style.display = 'block';
  if (tourMinimizado) {
    el.classList.add('recolhido');
    el.innerHTML = `
      <div class="tour-mini" id="tourExpandir" role="button" aria-label="Expandir tour">
        <span class="tour-mini-txt"><b>Passo ${idx + 1}/${TOUR_PASSOS.length}</b> · ${esc(passo.titulo)}</span>
        <span class="tour-mini-seta">▲</span>
        <button class="tour-ignorar" id="tourFechar" type="button">Ignorar</button>
      </div>`;
    document.getElementById('tourFechar').addEventListener('click', (e) => { e.stopPropagation(); pularTour(); });
    document.getElementById('tourExpandir').addEventListener('click', () => { tourMinimizado = false; renderTourWidget(); });
    return;
  }
  el.classList.remove('recolhido');
  el.innerHTML = `
    <div class="tour-cabecalho">
      <span>Tour guiado · Passo ${idx + 1} de ${TOUR_PASSOS.length}</span>
      <div style="display:flex; gap:10px; align-items:center;">
        <button class="tour-fechar" id="tourMinimizar" title="Recolher" style="font-size:15px;">▼</button>
      </div>
    </div>
    ${comemorar ? '<div class="tour-comemora">🎉 Boa! Passo concluído.</div>' : ''}
    <div class="tour-titulo">${esc(passo.titulo)}</div>
    <div class="tour-desc">${esc(passo.descricao)}</div>
    <button class="btn tour-btn" id="tourIr">Ir até lá</button>
    <button class="tour-ignorar" id="tourFechar" type="button">Ignorar tour</button>
  `;
  document.getElementById('tourFechar').addEventListener('click', pularTour);
  document.getElementById('tourMinimizar').addEventListener('click', () => { tourMinimizado = true; renderTourWidget(); });
  document.getElementById('tourIr').addEventListener('click', () => {
    tourMinimizado = true; // recolhe ao ir até a tela do passo, pra não tapar campos e botões
    if (passo.aba) mostrarAba(passo.aba); else irParaNovaOS();
    renderTourWidget();
  });
}


function onboardingChecklistHtml(passos) {
  const total = passos.length;
  const feitos = passos.filter(p => p.feito).length;
  if (feitos >= total) return '';
  const colapsado = localStorage.getItem(ONBOARDING_COLAPSADO_KEY) === '1';
  const pct = Math.round((feitos / total) * 100);
  const primeiroPendente = passos.findIndex(p => !p.feito);
  const ofereceTour = feitos === 0 && localStorage.getItem(TOUR_OFERECIDO_KEY) !== '1' && !tourAtivo();
  return `
    <div class="card onboarding-card">
      <div class="onboarding-cabecalho" id="onboardingToggle">
        <div class="card-titulo" style="margin-bottom:0;">
          <div class="card-icon-chip chip-azul"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_BANDEIRA}</svg></div>
          <h3>Primeiros passos</h3>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="onboarding-contador">${feitos}/${total}</span>
          <svg class="onboarding-chevron ${colapsado ? 'colapsado' : ''}" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </div>
      </div>
      <div class="onboarding-progresso"><div class="onboarding-progresso-fill" style="width:${pct}%"></div></div>
      ${ofereceTour ? `
      <div class="onboarding-oferta-tour" id="onboardingOfertaTour">
        <span>Quer um tour guiado rápido pelos primeiros passos?</span>
        <div style="display:flex; gap:8px;">
          <button class="btn tour-btn" id="btnAceitarTour" style="margin:0; width:auto; padding:8px 14px;">Sim, começar</button>
          <button class="onboarding-btn" id="btnRecusarTour" style="margin:0;">Não, obrigado</button>
        </div>
      </div>` : `
      <button class="onboarding-btn" id="btnFazerTourCompleto" style="margin:10px 0 0;">🎯 Fazer tour guiado</button>`}
      <div class="onboarding-lista ${colapsado ? 'hidden' : ''}" id="onboardingLista">
        ${passos.map((p, i) => `
          <div class="onboarding-item ${p.feito ? 'feito' : ''}">
            <div class="onboarding-marca">${p.feito ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">${ICONE_CHECK}</svg>` : (i + 1)}</div>
            <div class="onboarding-texto">
              <div class="onboarding-titulo">${esc(p.titulo)}</div>
              <div class="onboarding-desc">${esc(p.descricao)}</div>
            </div>
            ${p.feito ? '' : `<button class="onboarding-btn" data-onboarding-passo="${i}">Fazer →</button>`}
          </div>
        `).join('')}
      </div>
    </div>`;
}
const TEMA_ESCURO_KEY = 'estelar_tema_escuro';

function aplicarTema(escuro) {
  document.documentElement.setAttribute('data-tema', escuro ? 'escuro' : 'claro');
  localStorage.setItem(TEMA_ESCURO_KEY, escuro ? '1' : '0');
}

const MODO_VISUAL_KEY = 'estelar_modo_visual'; // 'mobile' | 'desktop' — ausente = automático por tamanho de tela
let modoVisualAtual = 'mobile';

function decidirModoVisualInicial() {
  const salvo = localStorage.getItem(MODO_VISUAL_KEY);
  if (salvo === 'mobile' || salvo === 'desktop') return salvo;
  return window.innerWidth >= 1024 ? 'desktop' : 'mobile';
}

function aplicarModoVisual(modo, manual) {
  modoVisualAtual = modo;
  document.body.classList.toggle('modo-desktop', modo === 'desktop');
  if (manual) localStorage.setItem(MODO_VISUAL_KEY, modo);
  const textoTopo = modo === 'desktop' ? '📱' : '🖥️';
  const btnTopo = document.getElementById('btnAlternarModoTopo');
  if (btnTopo) btnTopo.textContent = textoTopo;
  const btnSidebar = document.getElementById('btnAlternarModoSidebar');
  if (btnSidebar) btnSidebar.textContent = '📱 Usar versão mobile';
}

function alternarModoVisual() {
  const novo = modoVisualAtual === 'desktop' ? 'mobile' : 'desktop';
  aplicarModoVisual(novo, true);
  const abaAtiva = document.querySelector('.tab.ativa');
  mostrarAba(abaAtiva ? abaAtiva.dataset.tab : 'inicio');
}

window.addEventListener('resize', () => {
  if (localStorage.getItem(MODO_VISUAL_KEY)) return; // usuário já escolheu manualmente — não mexe mais
  const sugerido = window.innerWidth >= 1024 ? 'desktop' : 'mobile';
  if (sugerido !== modoVisualAtual) { aplicarModoVisual(sugerido, false); if (empresaAtual) mostrarAba(document.querySelector('.tab.ativa')?.dataset.tab || 'inicio'); }
});

function osKanbanColuna(itens) {
  if (!itens.length) return '<p class="vazio" style="padding:10px 0;">Nada por aqui.</p>';
  return itens.map(o => `
    <div class="lista-item" style="cursor:pointer;" data-kb-os="${o.id}">
      <div class="info">
        <div class="titulo-item">${esc(o.clientes ? o.clientes.nome : (o.descricao || 'Ordem de serviço'))}</div>
        <div class="sub-item">${esc(o.descricao || '')} · ${money(o.valor || 0)}</div>
        ${o.pago ? '<span class="status-tag status-concluido">Pago</span>' : (o.status === 'concluida' ? '<span class="status-tag status-cancelado">A receber</span>' : '')}
      </div>
    </div>`).join('');
}

function osKanbanSecaoHtml(titulo, cor, itens) {
  return `<div class="kanban-secao">
    <div class="kanban-cabecalho"><span class="status-tag status-${cor}">${titulo}</span><span class="contagem">${itens.length}</span></div>
    ${osKanbanColuna(itens)}
  </div>`;
}

function osStatusCardHtml(status, itens) {
  const config = {
    aberta: { titulo: 'Aberta', cor: 'azul', tag: 'agendado' },
    em_andamento: { titulo: 'Em andamento', cor: 'ambar', tag: 'agendado' },
    concluida: { titulo: 'Concluída', cor: 'verde', tag: 'concluido' }
  }[status];
  return `
    <div class="os-status-card os-status-${config.cor}" data-os-status-card="${status}">
      <div class="os-status-cabecalho" data-os-status-toggle="${status}">
        <div class="os-status-info">
          <span class="status-tag status-${config.tag}">${config.titulo}</span>
        </div>
        <div class="os-status-contagem-wrap">
          <span class="os-status-contagem-destaque">${itens.length}</span>
          <svg class="os-status-seta" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16"><polyline points="6 9 12 15 18 9"/></svg>
        </div>
      </div>
      <div class="os-status-corpo hidden">
        ${osKanbanColuna(itens)}
      </div>
    </div>`;
}

function osStatusCardsHtml(osPorStatus) {
  return `
    <div class="os-status-lista">
      ${osStatusCardHtml('aberta', osPorStatus.aberta)}
      ${osStatusCardHtml('em_andamento', osPorStatus.em_andamento)}
      ${osStatusCardHtml('concluida', osPorStatus.concluida)}
    </div>`;
}

function ligarTogglesOsStatus(container) {
  container.querySelectorAll('[data-os-status-toggle]').forEach(el => {
    el.addEventListener('click', () => {
      const card = el.closest('[data-os-status-card]');
      card.classList.toggle('aberto');
      card.querySelector('.os-status-corpo').classList.toggle('hidden');
    });
  });
}

function ligarCliquesKanban(container) {
  container.querySelectorAll('[data-kb-os]').forEach(el => {
    el.addEventListener('click', () => osAbrirComContexto({ osId: el.getAttribute('data-kb-os') }));
  });
}

function saudacaoAtual() {
  const h = new Date().getHours();
  if (h < 12) return 'Bom dia';
  if (h < 18) return 'Boa tarde';
  return 'Boa noite';
}

const ICONE_OS = '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>';
const ICONE_CLIENTE_MAIS = '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="17" y1="11" x2="23" y2="11"/>';
const ICONE_MOEDA = '<circle cx="12" cy="12" r="9"/><path d="M12 7v10M9.5 9.5a2.5 2.5 0 0 1 2.5-1.5h.5a2 2 0 0 1 0 4h-1a2 2 0 0 0 0 4h.5a2.5 2.5 0 0 0 2.5-1.5"/>';
const ICONE_CALENDARIO_CHECK = '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="M9 16l2 2 4-4"/>';
const ICONE_PREDIO = '<path d="M3 21h18"/><path d="M5 21V7l8-4v18"/><path d="M19 21V11l-6-4"/><line x1="9" y1="9" x2="9" y2="9.01"/><line x1="9" y1="12" x2="9" y2="12.01"/><line x1="9" y1="15" x2="9" y2="15.01"/>';
const ICONE_CADEADO = '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>';
const ICONE_DOWNLOAD = '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>';
const ICONE_SLIDERS = '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>';
const ICONE_LIVRO = '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>';
const ICONE_CORACAO = '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>';
const ICONE_BANDEIRA = '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>';
const ICONE_CHECK = '<polyline points="20 6 9 17 4 12"/>';

async function renderInicio() {
  const conteudo = document.getElementById("conteudo");
  conteudo.innerHTML = '<div class="card"><p class="vazio">Carregando...</p></div>';

  // Intervalo de hoje e amanhã no fuso local do aparelho (mesmo padrão de agRenderDia):
  // monta as datas locais e converte para ISO, sem deslocar o dia.
  const agoraInicio = new Date();
  const inicioHoje = new Date(agoraInicio.getFullYear(), agoraInicio.getMonth(), agoraInicio.getDate(), 0, 0, 0);
  const fimAmanha = new Date(agoraInicio.getFullYear(), agoraInicio.getMonth(), agoraInicio.getDate() + 1, 23, 59, 59);
  const [{ data: osData }, { data: clientesData }, { data: agendaConcluida }, { data: agendaHojeAmanha }, { count: orcamentosCount }, { count: contratosCount }] = await Promise.all([
    supabaseClient.from('ordens_servico').select('id,status,valor,pago,data_pagamento,descricao,created_at,clientes(nome)').eq('empresa_id', empresaAtual.id).order('created_at', { ascending: false }),
    supabaseClient.from('clientes').select('id,nome,intervalo_retorno_dias').eq('empresa_id', empresaAtual.id),
    supabaseClient.from('agenda').select('cliente_id,data_hora').eq('empresa_id', empresaAtual.id).eq('status', 'concluido').order('data_hora', { ascending: false }),
    supabaseClient.from('agenda').select('id,cliente_id,titulo,tipo,data_hora,status,clientes(nome)').eq('empresa_id', empresaAtual.id).neq('status', 'cancelado').gte('data_hora', inicioHoje.toISOString()).lte('data_hora', fimAmanha.toISOString()).order('data_hora'),
    supabaseClient.from('orcamentos').select('id', { count: 'exact', head: true }).eq('empresa_id', empresaAtual.id),
    supabaseClient.from('contratos').select('id', { count: 'exact', head: true }).eq('empresa_id', empresaAtual.id)
  ]);

  const os = osData || [];
  const osPorStatus = {
    aberta: os.filter(o => o.status === 'aberta'),
    em_andamento: os.filter(o => o.status === 'em_andamento'),
    concluida: os.filter(o => o.status === 'concluida')
  };
  const emExecucao = os.filter(o => o.status !== 'concluida').reduce((s, o) => s + (parseFloat(o.valor) || 0), 0);
  const aReceber = osPorStatus.concluida.filter(o => !o.pago).reduce((s, o) => s + (parseFloat(o.valor) || 0), 0);

  const hoje = new Date();
  const recebidoMes = os.filter(o => {
    if (!o.pago || !o.data_pagamento) return false;
    const d = new Date(o.data_pagamento);
    return d.getMonth() === hoje.getMonth() && d.getFullYear() === hoje.getFullYear();
  }).reduce((s, o) => s + (parseFloat(o.valor) || 0), 0);

  const ultimaVisitaPorCliente = {};
  (agendaConcluida || []).forEach(a => { if (!ultimaVisitaPorCliente[a.cliente_id]) ultimaVisitaPorCliente[a.cliente_id] = a.data_hora; });

  const hojeSemHora = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  const visitas = (clientesData || [])
    .filter(c => c.intervalo_retorno_dias && ultimaVisitaPorCliente[c.id])
    .map(c => {
      const proxima = new Date(ultimaVisitaPorCliente[c.id]);
      proxima.setDate(proxima.getDate() + c.intervalo_retorno_dias);
      const diffDias = Math.round((proxima - hojeSemHora) / 86400000);
      return { id: c.id, nome: c.nome, diffDias, proxima };
    })
    .filter(v => v.diffDias <= 15)
    .sort((a, b) => a.diffDias - b.diffDias);

  const visitasHtml = visitas.length
    ? visitas.map(v => {
        const vencida = v.diffDias < 0;
        const label = vencida ? `Vencida há ${Math.abs(v.diffDias)} dia(s)` : (v.diffDias === 0 ? 'Hoje' : `Em ${v.diffDias} dias`);
        return `<div class="lista-item" style="cursor:pointer;" data-ir-cliente="${v.id}">
          <div class="info">
            <div class="titulo-item">${esc(v.nome)}</div>
            <div class="sub-item">Prevista para ${v.proxima.toLocaleDateString('pt-BR')}</div>
          </div>
          <span class="status-tag status-${vencida ? 'cancelado' : 'agendado'}">${label}</span>
        </div>`;
      }).join('')
    : '<p class="vazio">Nenhuma visita vencida ou próxima nos próximos 15 dias.</p>';

  const compromissosHtml = (agendaHojeAmanha || []).length
    ? (agendaHojeAmanha || []).map(a => {
        const d = new Date(a.data_hora);
        const ehHoje = d.getFullYear() === hojeSemHora.getFullYear() && d.getMonth() === hojeSemHora.getMonth() && d.getDate() === hojeSemHora.getDate();
        const diaLabel = ehHoje ? 'Hoje' : 'Amanhã';
        const hora = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        const nome = a.clientes ? a.clientes.nome : (a.titulo || 'Sem cliente');
        const detalhe = a.clientes && a.titulo ? `${agTipoLabel(a.tipo)} · ${a.titulo}` : agTipoLabel(a.tipo);
        return `<div class="lista-item" ${a.cliente_id ? `style="cursor:pointer;" data-ir-cliente="${a.cliente_id}"` : ''}>
          <div class="info">
            <div class="titulo-item">${esc(nome)}</div>
            <div class="sub-item">${diaLabel} às ${hora} · ${esc(detalhe)}</div>
          </div>
          <span class="status-tag status-${esc(a.status)}">${esc(a.status)}</span>
        </div>`;
      }).join('')
    : '<p class="vazio">Nenhum compromisso hoje ou amanhã.</p>';

  const oculto = localStorage.getItem(FINANCEIRO_OCULTO_KEY) === '1';
  const financeiroConteudo = oculto
    ? '<p class="vazio">Valores ocultos. Toque no olho para mostrar.</p>'
    : `
      <div class="lista-item"><div class="info"><div class="titulo-item">Recebido este mês</div><div class="sub-item">Ordens de serviço pagas</div></div><span style="font-weight:800; color:var(--sucesso); font-family:'Manrope',sans-serif;">${money(recebidoMes)}</span></div>
      <div class="lista-item"><div class="info"><div class="titulo-item">A receber</div><div class="sub-item">Concluídas, ainda não pagas</div></div><span style="font-weight:800; color:var(--ambar-escuro); font-family:'Manrope',sans-serif;">${money(aReceber)}</span></div>
      <div class="lista-item"><div class="info"><div class="titulo-item">Em execução</div><div class="sub-item">OS abertas ou em andamento</div></div><span style="font-weight:800; color:var(--cinza-texto); font-family:'Manrope',sans-serif;">${money(emExecucao)}</span></div>
    `;

  const isDesktop = modoVisualAtual === 'desktop';
  let dadosMeses = [], variacaoReceita = null, variacaoOS = null;
  if (isDesktop) {
    const mesmoMesInicio = (data, ref) => data.getMonth() === ref.getMonth() && data.getFullYear() === ref.getFullYear();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(hoje.getFullYear(), hoje.getMonth() - i, 1);
      const criadasNoMes = os.filter(o => mesmoMesInicio(new Date(o.created_at), d));
      const recebidoNoMes = os.filter(o => o.pago && o.data_pagamento && mesmoMesInicio(new Date(o.data_pagamento), d)).reduce((s, o) => s + (parseFloat(o.valor) || 0), 0);
      dadosMeses.push({
        label: d.toLocaleDateString('pt-BR', { month: 'short' }),
        recebido: recebidoNoMes,
        abertas: criadasNoMes.filter(o => o.status === 'aberta').length,
        andamento: criadasNoMes.filter(o => o.status === 'em_andamento').length,
        concluidas: criadasNoMes.filter(o => o.status === 'concluida').length,
        total: criadasNoMes.length
      });
    }
    const atual = dadosMeses[5], anterior = dadosMeses[4];
    variacaoReceita = anterior.recebido > 0 ? Math.round(((atual.recebido - anterior.recebido) / anterior.recebido) * 100) : null;
    variacaoOS = anterior.total > 0 ? Math.round(((atual.total - anterior.total) / anterior.total) * 100) : null;
  }

  function variacaoHtml(v) {
    if (v === null) return '';
    const cor = v >= 0 ? 'var(--sucesso)' : 'var(--erro)';
    const seta = v >= 0 ? '↑' : '↓';
    return `<span style="color:${cor}; font-weight:700; font-size:12px; margin-left:6px;">${seta} ${Math.abs(v)}% vs mês anterior</span>`;
  }

  const statsDesktopHtml = !isDesktop ? '' : `
    <div class="grid-desktop-3" style="margin-bottom:16px;">
      <div class="card" style="margin-bottom:0;">
        <div class="sub-item" style="text-transform:uppercase; font-weight:700; font-size:11px;">Recebido este mês</div>
        <div style="font-family:'Manrope',sans-serif; font-weight:800; font-size:26px; color:var(--sucesso); margin-top:4px;">${oculto ? '••••' : money(recebidoMes)}</div>
        ${oculto ? '' : variacaoHtml(variacaoReceita)}
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="sub-item" style="text-transform:uppercase; font-weight:700; font-size:11px;">A receber</div>
        <div style="font-family:'Manrope',sans-serif; font-weight:800; font-size:26px; color:var(--ambar-escuro); margin-top:4px;">${oculto ? '••••' : money(aReceber)}</div>
      </div>
      <div class="card" style="margin-bottom:0;">
        <div class="sub-item" style="text-transform:uppercase; font-weight:700; font-size:11px;">Ordens de serviço este mês</div>
        <div style="font-family:'Manrope',sans-serif; font-weight:800; font-size:26px; color:var(--escuro); margin-top:4px;">${dadosMeses[5].total}</div>
        ${variacaoHtml(variacaoOS)}
      </div>
    </div>
  `;

  const graficosDesktopHtml = !isDesktop ? '' : `
    <div class="card">
      <div class="card-titulo"><h3>Receita — últimos 6 meses</h3></div>
      <canvas id="graficoReceitaDesktop" height="80"></canvas>
    </div>
    <div class="card">
      <div class="card-titulo"><h3>Ordens de serviço por status — últimos 6 meses</h3></div>
      <canvas id="graficoOsDesktop" height="80"></canvas>
    </div>
  `;

  const dadosEmpresaCfg = empresaAtual.precos.dadosEmpresa || {};
  const passosOnboarding = [
    { feito: empresaAtual.nome_empresa !== 'Minha Empresa' && !!dadosEmpresaCfg.telefone, titulo: 'Complete os dados da sua empresa', descricao: 'Nome, telefone e endereço aparecem nos orçamentos e contratos enviados ao cliente.', aba: 'config' },
    { feito: (clientesData || []).length > 0, titulo: 'Cadastre seu primeiro cliente', descricao: 'É a partir dele que você gera orçamentos, contratos e agenda visitas.', aba: 'clientes' },
    { feito: (orcamentosCount || 0) > 0 || (contratosCount || 0) > 0, titulo: 'Gere um orçamento ou contrato', descricao: 'Monte uma proposta e envie direto pelo WhatsApp ou em PDF.', aba: 'avulso' },
    { feito: os.length > 0, titulo: 'Crie sua primeira Ordem de Serviço', descricao: 'Acompanhe o serviço do agendamento até o pagamento.', aba: null }
  ];
  const onboardingHtml = onboardingChecklistHtml(passosOnboarding);

  conteudo.innerHTML = `
    <div class="saudacao">${saudacaoAtual()}, ${esc(empresaAtual.nome_empresa)}</div>
    <div class="saudacao-sub">${hoje.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' })}</div>

    ${trialBannerHtml()}
    ${onboardingHtml}

    <div class="atalhos-row">
      <button class="atalho-btn atalho-primario" id="btnAtalhoNovaOS">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_OS}</svg>
        <span>Nova OS</span>
      </button>
      <button class="atalho-btn atalho-secundario" id="btnAtalhoNovoCliente">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_CLIENTE_MAIS}</svg>
        <span>Novo cliente</span>
      </button>
    </div>

    ${statsDesktopHtml}
    ${isDesktop ? '<div class="grid-desktop-2">' : ''}
    ${graficosDesktopHtml}
    <div class="card">
      <div class="card-titulo"><div class="card-icon-chip chip-azul"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_OS}</svg></div><h3>Ordens de serviço</h3></div>
      ${osStatusCardsHtml(osPorStatus)}
    </div>

    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
        <div class="card-titulo" style="margin-bottom:0;"><div class="card-icon-chip chip-verde"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_MOEDA}</svg></div><h3>Financeiro</h3></div>
        <div style="display:flex; gap:6px;">
          <button class="icon-btn" id="btnVerFinanceiroDetalhado" title="Ver detalhes">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M18 17V9M13 17V5M8 17v-3"/></svg>
          </button>
          <button class="icon-btn" id="btnOcultarFinanceiro" title="Ocultar/mostrar valores">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${oculto
              ? '<path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a18.6 18.6 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>'
              : '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'}</svg>
          </button>
        </div>
      </div>
      <div id="financeiroConteudo">${financeiroConteudo}</div>
    </div>
    ${isDesktop ? '</div>' : ''}

    <div class="card">
      <div class="card-titulo"><div class="card-icon-chip chip-azul"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_CALENDARIO_CHECK}</svg></div><h3>Hoje e amanhã</h3></div>
      ${compromissosHtml}
    </div>

    <div class="card">
      <div class="card-titulo"><div class="card-icon-chip chip-ambar"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_CALENDARIO_CHECK}</svg></div><h3>Clientes — visitas vencidas ou próximas</h3></div>
      ${visitasHtml}
    </div>
  `;

  if (isDesktop) inicializarGraficosDesktop(dadosMeses);

  document.getElementById('btnOcultarFinanceiro').addEventListener('click', () => {
    const novoEstado = localStorage.getItem(FINANCEIRO_OCULTO_KEY) === '1' ? '0' : '1';
    localStorage.setItem(FINANCEIRO_OCULTO_KEY, novoEstado);
    renderInicio();
  });
  document.getElementById('btnVerFinanceiroDetalhado').addEventListener('click', () => abrirFinanceiroDetalhado(0, 'todos'));
  conteudo.querySelectorAll('[data-ir-cliente]').forEach(el => {
    el.addEventListener('click', () => irParaFichaCliente(el.getAttribute('data-ir-cliente')));
  });
  ligarCliquesKanban(conteudo);
  ligarTogglesOsStatus(conteudo);
  document.getElementById('btnAtalhoNovaOS').addEventListener('click', irParaNovaOS);
  document.getElementById('btnAtalhoNovoCliente').addEventListener('click', irParaNovoClienteAtalho);
  document.getElementById('btnIniciarTrial')?.addEventListener('click', iniciarTrialCompleto);
  document.getElementById('btnDispensarTrial')?.addEventListener('click', dispensarTrialBanner);
  document.getElementById('btnVerPlanosTrial')?.addEventListener('click', () => mostrarAba('config'));
  document.getElementById('onboardingToggle')?.addEventListener('click', () => {
    const colapsadoAgora = localStorage.getItem(ONBOARDING_COLAPSADO_KEY) === '1';
    localStorage.setItem(ONBOARDING_COLAPSADO_KEY, colapsadoAgora ? '0' : '1');
    document.getElementById('onboardingLista').classList.toggle('hidden');
    document.querySelector('.onboarding-chevron').classList.toggle('colapsado');
  });
  document.getElementById('btnAceitarTour')?.addEventListener('click', () => iniciarTourNoPasso(passosOnboarding.findIndex(p => !p.feito)));
  document.getElementById('btnRecusarTour')?.addEventListener('click', () => { localStorage.setItem(TOUR_OFERECIDO_KEY, '1'); mostrarAba('inicio'); });
  document.getElementById('btnFazerTourCompleto')?.addEventListener('click', () => iniciarTourNoPasso(passosOnboarding.findIndex(p => !p.feito)));
  conteudo.querySelectorAll('[data-onboarding-passo]').forEach(el => {
    el.addEventListener('click', () => {
      iniciarTourNoPasso(parseInt(el.getAttribute('data-onboarding-passo')));
    });
  });
}

/* ===================== GRÁFICOS (INÍCIO DESKTOP) ===================== */
let _graficoReceitaChart = null, _graficoOsChart = null;

// Cores do gráfico seguem o tema (claro/escuro) lendo as mesmas variáveis do app.
function finCoresGrafico() {
  const cs = getComputedStyle(document.body);
  return {
    texto: (cs.getPropertyValue('--cinza-texto') || '').trim() || '#64748b',
    linha: (cs.getPropertyValue('--cinza-linha') || '').trim() || '#e2e8f0'
  };
}

// Valor curto pro eixo do gráfico: 1500 -> "R$ 1,5 mil"
function finMoedaCurta(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1000) return 'R$ ' + (n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mil';
  return 'R$ ' + n.toLocaleString('pt-BR', { maximumFractionDigits: 0 });
}

function inicializarGraficosDesktop(dadosMeses) {
  if (!window.Chart) return;
  const elReceita = document.getElementById('graficoReceitaDesktop');
  const elOs = document.getElementById('graficoOsDesktop');
  if (!elReceita || !elOs) return;

  if (_graficoReceitaChart) _graficoReceitaChart.destroy();
  if (_graficoOsChart) _graficoOsChart.destroy();

  const cores = finCoresGrafico();
  const media = dadosMeses.reduce((s, m) => s + m.recebido, 0) / (dadosMeses.length || 1);
  const ultimo = dadosMeses.length - 1;

  _graficoReceitaChart = new Chart(elReceita, {
    type: 'bar',
    data: {
      labels: dadosMeses.map(m => m.label),
      datasets: [
        {
          type: 'bar',
          label: 'Recebido',
          data: dadosMeses.map(m => m.recebido),
          // meses anteriores mais claros, mês atual em destaque
          backgroundColor: dadosMeses.map((m, i) => i === ultimo ? '#2563eb' : 'rgba(37,99,235,.45)'),
          borderRadius: 6,
          maxBarThickness: 46
        },
        {
          type: 'line',
          label: 'Média dos 6 meses',
          data: dadosMeses.map(() => media),
          borderColor: '#F2734A',
          borderDash: [6, 5],
          borderWidth: 2,
          pointRadius: 0,
          fill: false
        }
      ]
    },
    options: {
      responsive: true,
      plugins: {
        legend: { position: 'bottom', labels: { color: cores.texto, usePointStyle: true, boxWidth: 8 } },
        tooltip: { callbacks: { label: (ctx) => ' ' + ctx.dataset.label + ': ' + money(ctx.parsed.y || 0) } }
      },
      scales: {
        x: { ticks: { color: cores.texto }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: cores.texto, callback: (v) => finMoedaCurta(v) }, grid: { color: cores.linha } }
      }
    }
  });

  _graficoOsChart = new Chart(elOs, {
    type: 'bar',
    data: {
      labels: dadosMeses.map(m => m.label),
      datasets: [
        { label: 'Aberta', data: dadosMeses.map(m => m.abertas), backgroundColor: '#2563eb', borderRadius: 4 },
        { label: 'Em andamento', data: dadosMeses.map(m => m.andamento), backgroundColor: '#f59e0b', borderRadius: 4 },
        { label: 'Concluída', data: dadosMeses.map(m => m.concluidas), backgroundColor: '#16a34a', borderRadius: 4 }
      ]
    },
    options: {
      responsive: true,
      scales: {
        x: { stacked: true, ticks: { color: cores.texto }, grid: { display: false } },
        y: { stacked: true, beginAtZero: true, ticks: { stepSize: 1, color: cores.texto }, grid: { color: cores.linha } }
      },
      plugins: { legend: { position: 'bottom', labels: { color: cores.texto, usePointStyle: true, boxWidth: 8 } } }
    }
  });
}

/* ===================== FINANCEIRO DETALHADO ===================== */
const FINANCEIRO_FILTROS = [
  { chave: 'todos', label: 'Todos' },
  { chave: 'pago', label: 'Pagas' },
  { chave: 'a_receber', label: 'A receber' },
  { chave: 'em_execucao', label: 'Em execução' }
];

// Tipos de serviço usados no filtro e nos gráficos. A OS não guarda o tipo numa coluna própria:
// ele é deduzido do orçamento/contrato de origem (mesmo vocabulário do Orçamento avulso).
const FIN_TIPOS = [
  { chave: 'instalacao', label: 'Instalação', cor: '#2563eb' },
  { chave: 'manutencao', label: 'Manutenção', cor: '#F2734A' },
  { chave: 'higienizacao', label: 'Higienização', cor: '#16a34a' },
  { chave: 'pmoc', label: 'Contrato PMOC', cor: '#7c3aed' },
  { chave: 'misto', label: 'Vários serviços', cor: '#0891b2' },
  { chave: 'outro', label: 'Sem tipo', cor: '#94a3b8' }
];
const FIN_TIPOS_SIMPLES = ['instalacao', 'manutencao', 'higienizacao'];

function finTipoInfo(chave) {
  return FIN_TIPOS.find(t => t.chave === chave) || FIN_TIPOS[FIN_TIPOS.length - 1];
}

// Lê os tipos de serviço dos itens guardados (formato antigo: it.tipo; formato novo: it.titulo).
function finTipoDeItens(dados) {
  if (!dados) return [];
  const doTitulo = (t) => {
    const s = String(t || '').toLowerCase();
    if (s.startsWith('instala')) return 'instalacao';
    if (s.startsWith('manuten')) return 'manutencao';
    if (s.startsWith('higieniza')) return 'higienizacao';
    return null;
  };
  const tipos = [];
  if (Array.isArray(dados.items)) {
    dados.items.forEach(it => {
      const t = FIN_TIPOS_SIMPLES.includes(it.tipo) ? it.tipo : doTitulo(it.titulo);
      if (t) tipos.push(t);
    });
  } else if (FIN_TIPOS_SIMPLES.includes(dados.tipo)) {
    tipos.push(dados.tipo);
  }
  return tipos;
}

function finClassificarOS(o, tiposPorOrcamento) {
  if (o.contrato_id) return 'pmoc';
  let tipos = finTipoDeItens(o.dados);
  if (!tipos.length && o.orcamento_id && tiposPorOrcamento && tiposPorOrcamento[o.orcamento_id]) tipos = tiposPorOrcamento[o.orcamento_id];
  if (!tipos.length) return 'outro';
  return tipos.every(t => t === tipos[0]) ? tipos[0] : 'misto';
}

// OS antigas sem snapshot de itens: busca o tipo direto no orçamento de origem (em lotes pequenos).
async function finCarregarTiposOrcamentos(listaOS) {
  const ids = [...new Set(listaOS
    .filter(o => !o.contrato_id && o.orcamento_id && !finTipoDeItens(o.dados).length)
    .map(o => o.orcamento_id))];
  const mapa = {};
  for (let i = 0; i < ids.length; i += 40) {
    try {
      const { data } = await supabaseClient.from('orcamentos').select('id,dados').in('id', ids.slice(i, i + 40));
      (data || []).forEach(r => { const t = finTipoDeItens(r.dados); if (t.length) mapa[r.id] = t; });
    } catch (e) { console.warn('Não foi possível ler o tipo de serviço de alguns orçamentos:', e); }
  }
  return mapa;
}

function finLinkCobranca(o, tipoChave, dias) {
  const tel = String((o.clientes && o.clientes.telefone) || '').replace(/\D/g, '');
  if (tel.length < 10) return null;
  const numero = (tel.startsWith('55') && tel.length >= 12) ? tel : '55' + tel;
  const primeiroNome = o.clientes && o.clientes.nome ? String(o.clientes.nome).trim().split(/\s+/)[0] : '';
  const servico = FIN_TIPOS_SIMPLES.includes(tipoChave) ? 'do serviço de ' + finTipoInfo(tipoChave).label.toLowerCase() : 'do serviço realizado';
  const quando = dias > 0 ? ' (concluído há ' + dias + ' dia' + (dias === 1 ? '' : 's') + ')' : '';
  const texto = `Olá${primeiroNome ? ', ' + primeiroNome : ''}! Tudo bem? Passando para lembrar do pagamento ${servico}${quando}, no valor de ${money(parseFloat(o.valor) || 0)}. Qualquer dúvida é só me chamar. Obrigado! — ${empresaAtual.nome_empresa}`;
  return `https://wa.me/${numero}?text=${encodeURIComponent(texto)}`;
}

const FIN_DESP_CATEGORIAS = [
  { chave: 'material', label: 'Material e peças', cor: '#2563eb' },
  { chave: 'combustivel', label: 'Combustível', cor: '#F2734A' },
  { chave: 'mao_de_obra', label: 'Mão de obra / ajudante', cor: '#16a34a' },
  { chave: 'ferramentas', label: 'Ferramentas e equipamentos', cor: '#7c3aed' },
  { chave: 'veiculo', label: 'Veículo e manutenção', cor: '#0891b2' },
  { chave: 'taxas', label: 'Taxas e impostos', cor: '#dc2626' },
  { chave: 'marketing', label: 'Marketing', cor: '#d97706' },
  { chave: 'outros', label: 'Outros', cor: '#94a3b8' }
];
const FIN_DESP_FORMAS = [
  { chave: 'pix', label: 'PIX' },
  { chave: 'dinheiro', label: 'Dinheiro' },
  { chave: 'cartao', label: 'Cartão' },
  { chave: 'boleto', label: 'Boleto' },
  { chave: 'outro', label: 'Outro' }
];
function finDespCategoria(chave) { return FIN_DESP_CATEGORIAS.find(c => c.chave === chave) || FIN_DESP_CATEGORIAS[FIN_DESP_CATEGORIAS.length - 1]; }
// Datas "YYYY-MM-DD" sem fuso: interpreta como dia local (evita cair no dia anterior no Brasil)
function finParseDataLocal(str) {
  const p = String(str || '').slice(0, 10).split('-').map(Number);
  return new Date(p[0] || 1970, (p[1] || 1) - 1, p[2] || 1);
}
function finHojeISO() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// ===== Custo por OS =====
// Custo de OS é uma despesa comum com vínculo (despesas.os_id): entra no
// Financeiro uma única vez, sem duplicar. Requer a migration
// supabase/migrations/20261217_despesas_os_id.sql aplicada no Supabase.
// Sem a coluna, a tela avisa e não grava nada (degradação segura).
function osCustosErroSemColuna(error) {
  if (!error) return false;
  const txt = String(error.message || '') + ' ' + String(error.details || '') + ' ' + String(error.hint || '');
  return error.code === '42703' || error.code === 'PGRST204' || /os_id/.test(txt);
}
function osCustosCardHtml() {
  return `
    <div class="card" id="osCustosCard">
      <h3 style="font-size:15px;">Custos desta OS</h3>
      <p class="note" style="margin-top:-4px;">Material, combustível, transporte e outros gastos do serviço. Cada custo lançado aqui também entra como despesa no Financeiro — uma vez só, sem duplicar.</p>
      <div id="osCustosCorpo"><p class="vazio">Carregando custos...</p></div>
    </div>`;
}
async function ligarEventosCustosOS(osExistente) {
  if (modoFuncionario) return; // ajudante não vê custos/lucro (conta principal apenas)
  const corpo = document.getElementById('osCustosCorpo');
  if (!corpo || !osExistente) return;
  const valorCobrado = parseFloat(osExistente.valor) || 0;

  const renderizar = (custos) => {
    const totalCustos = custos.reduce((s, c) => s + (parseFloat(c.valor) || 0), 0);
    const lucro = valorCobrado - totalCustos;
    const margem = valorCobrado > 0 ? Math.round((lucro / valorCobrado) * 100) : null;
    const linhas = custos.length ? custos.map(c => `
        <div class="lista-item">
          <div class="info">
            <div class="titulo-item">${esc(c.descricao)}</div>
            <div class="sub-item">${esc(finDespCategoria(c.categoria).label)} · ${finParseDataLocal(c.data_despesa).toLocaleDateString('pt-BR')}</div>
          </div>
          <span style="font-weight:800; color:var(--erro); font-family:'Manrope',sans-serif;">${money(parseFloat(c.valor) || 0)}</span>
          <div class="acoes"><button class="icon-btn perigo" data-os-custo-del="${esc(c.id)}" title="Excluir custo">✕</button></div>
        </div>`).join('') : '<p class="vazio">Nenhum custo lançado nesta OS ainda.</p>';
    corpo.innerHTML = `
      ${linhas}
      <div class="item-subtotal" style="margin-top:8px; padding-top:10px;"><span>Valor cobrado</span><b>${money(valorCobrado)}</b></div>
      <div class="item-subtotal"><span>Total de custos</span><b>− ${money(totalCustos)}</b></div>
      <div class="item-subtotal"><span>Lucro da OS${margem != null ? ' (' + margem + '%)' : ''}</span><b style="color:${lucro >= 0 ? 'var(--sucesso)' : 'var(--erro)'};">${money(lucro)}</b></div>
      <div style="margin-top:14px; padding:12px; border:1.5px solid var(--cinza-linha); border-radius:12px;">
        <label>Descrição do custo</label><input type="text" id="osCustoDesc" placeholder="Ex.: tubo de cobre, gasolina, ajudante">
        <label>Categoria</label>
        <select id="osCustoCategoria">${FIN_DESP_CATEGORIAS.map(c => `<option value="${c.chave}">${esc(c.label)}</option>`).join('')}</select>
        <label>Valor (R$)</label><input type="number" id="osCustoValor" step="0.01" min="0" inputmode="decimal" placeholder="0,00">
        <label>Data</label><input type="date" id="osCustoData" value="${finHojeISO()}">
        <div class="msg" id="osCustoMsg"></div>
        <button class="btn btn-secundario" id="osCustoAdicionarBtn" style="margin-top:8px;">+ Adicionar custo</button>
      </div>`;
    corpo.querySelectorAll('[data-os-custo-del]').forEach(el => el.addEventListener('click', async (e) => {
      if (!(await confirmarAcao('Excluir este custo? Ele também sai das despesas do Financeiro.', { titulo: 'Excluir custo', textoConfirmar: 'Excluir' }))) return;
      const { data, error } = await supabaseClient.from('despesas').delete()
        .eq('id', el.getAttribute('data-os-custo-del')).eq('empresa_id', empresaAtual.id).select('id');
      if (error || !data || !data.length) { mostrarToast('Erro ao excluir o custo.', 'erro'); return; }
      mostrarToast('Custo excluído.', 'sucesso');
      await carregar();
    }));
    document.getElementById('osCustoAdicionarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, adicionar));
  };

  const adicionar = async () => {
    const msg = document.getElementById('osCustoMsg');
    const descricao = document.getElementById('osCustoDesc').value.trim();
    const valor = parseFloat(document.getElementById('osCustoValor').value);
    const dataDesp = document.getElementById('osCustoData').value;
    if (!descricao) { msg.className = 'msg erro'; msg.textContent = 'Informe a descrição do custo.'; marcarCampoInvalido(document.getElementById('osCustoDesc')); return; }
    if (!(valor > 0)) { msg.className = 'msg erro'; msg.textContent = 'Informe um valor maior que zero.'; marcarCampoInvalido(document.getElementById('osCustoValor')); return; }
    if (!dataDesp) { msg.className = 'msg erro'; msg.textContent = 'Informe a data.'; marcarCampoInvalido(document.getElementById('osCustoData')); return; }
    const { error } = await supabaseClient.from('despesas').insert({
      empresa_id: empresaAtual.id,
      os_id: osExistente.id,
      descricao,
      categoria: document.getElementById('osCustoCategoria').value,
      valor: Math.round(valor * 100) / 100,
      data_despesa: dataDesp
    });
    if (error) {
      console.error('Erro ao salvar custo da OS:', error);
      msg.className = 'msg erro';
      // Sem a coluna os_id nada foi gravado; os valores ficam no formulário.
      msg.textContent = osCustosErroSemColuna(error)
        ? 'Custo não salvo: falta aplicar a migration de custo por OS no Supabase (arquivo supabase/migrations/20261217_despesas_os_id.sql). O que você digitou continua aqui.'
        : 'Não foi possível salvar o custo. Confira a conexão e tente de novo — o que você digitou continua aqui.';
      return;
    }
    mostrarToast('Custo lançado nesta OS e no Financeiro.', 'sucesso');
    await carregar();
  };

  const carregar = async () => {
    const { data, error } = await supabaseClient.from('despesas')
      .select('*').eq('empresa_id', empresaAtual.id).eq('os_id', osExistente.id)
      .order('data_despesa', { ascending: false });
    if (error) {
      corpo.innerHTML = osCustosErroSemColuna(error)
        ? '<p class="vazio">Custo por OS ainda não ativado neste banco: falta aplicar a migration <b>supabase/migrations/20261217_despesas_os_id.sql</b> no Supabase (SQL Editor). Nada foi alterado — depois de aplicar, abra esta OS de novo.</p>'
        : '<p class="vazio">Não foi possível carregar os custos desta OS. Verifique a conexão e abra a OS de novo.</p>';
      return;
    }
    renderizar(data || []);
  };

  await carregar();
}

let _finChartMeses = null, _finChartTipos = null;
function finDestruirGraficos() {
  if (_finChartMeses) { _finChartMeses.destroy(); _finChartMeses = null; }
  if (_finChartTipos) { _finChartTipos.destroy(); _finChartTipos = null; }
}

async function abrirFinanceiroDetalhado(mesOffset = 0, filtro = 'todos', tipo = 'todos') {
  const conteudo = document.getElementById('conteudo');
  finDestruirGraficos();
  conteudo.innerHTML = '<div class="card"><p class="vazio">Carregando...</p></div>';

  const { data: osData, error: erroOS } = await supabaseClient.from('ordens_servico')
    .select('id,status,valor,pago,data_pagamento,descricao,created_at,orcamento_id,contrato_id,dados,clientes(nome,telefone),agenda(data_hora)')
    .eq('empresa_id', empresaAtual.id)
    .order('created_at', { ascending: false });
  if (erroOS) {
    conteudo.innerHTML = '<div class="card"><p class="vazio">Não foi possível carregar o financeiro. Verifique a conexão e tente de novo.</p></div><span class="voltar-link" id="btnVoltarInicio">← Voltar pro Início</span>';
    document.getElementById('btnVoltarInicio').addEventListener('click', renderInicio);
    return;
  }
  const osBruta = osData || [];
  // Despesas ficam em tabela própria; se ela ainda não existir no banco, a tela segue funcionando sem elas
  const { data: despData, error: erroDesp } = await supabaseClient.from('despesas')
    .select('*').eq('empresa_id', empresaAtual.id).order('data_despesa', { ascending: false }).limit(5000);
  const despesasIndisponivel = !!erroDesp;
  const despesas = (despData || []).map(d => Object.assign({}, d, { _data: finParseDataLocal(d.data_despesa), _valor: parseFloat(d.valor) || 0 }));
  const tiposPorOrcamento = await finCarregarTiposOrcamentos(osBruta);
  const osTodas = osBruta.map(o => Object.assign({}, o, { _tipo: finClassificarOS(o, tiposPorOrcamento) }));

  const valorDe = (o) => parseFloat(o.valor) || 0;
  const soma = (lista) => lista.reduce((s, o) => s + valorDe(o), 0);
  const hoje = new Date();
  const hojeSemHora = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  const refMes = new Date(hoje.getFullYear(), hoje.getMonth() + mesOffset, 1);
  const labelMes = refMes.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  const mesmoMes = (data, ref) => data.getMonth() === ref.getMonth() && data.getFullYear() === ref.getFullYear();
  // Data de execução do serviço (compromisso vinculado na agenda); se não houver, usa a data de criação da OS
  const dataExecucaoOS = (o) => o.agenda?.data_hora ? new Date(o.agenda.data_hora) : new Date(o.created_at);
  const diasDesde = (data) => Math.max(0, Math.floor((hojeSemHora - new Date(data.getFullYear(), data.getMonth(), data.getDate())) / 86400000));
  const ehAReceber = (o) => o.status === 'concluida' && !o.pago;

  // Filtro por tipo de serviço vale pra tudo na tela (números, lista e gráficos), menos a pizza de tipos
  const tiposComDados = new Set(osTodas.map(o => o._tipo));
  if (tipo !== 'todos' && !FIN_TIPOS.some(t => t.chave === tipo)) tipo = 'todos';
  const base = tipo === 'todos' ? osTodas : osTodas.filter(o => o._tipo === tipo);

  const dataRefMes = (o) => (o.pago && o.data_pagamento) ? new Date(o.data_pagamento) : dataExecucaoOS(o);
  const aplicaStatus = (lista) => ({
    todos: lista,
    pago: lista.filter(o => o.pago),
    a_receber: lista.filter(ehAReceber),
    em_execucao: lista.filter(o => o.status !== 'concluida')
  }[filtro] || lista);

  const osMesBase = base.filter(o => mesmoMes(dataRefMes(o), refMes));
  // "A receber" lista tudo que está em aberto, de qualquer mês (o atraso é justamente o que importa cobrar);
  // os outros filtros olham só o mês escolhido.
  const listaFiltrada = filtro === 'a_receber' ? base.filter(ehAReceber) : aplicaStatus(osMesBase);
  if (filtro === 'a_receber') listaFiltrada.sort((a, b) => dataExecucaoOS(a) - dataExecucaoOS(b));
  const totalFiltrado = soma(listaFiltrada);

  // Indicadores do topo
  const pagasNoMes = (lista, ref) => lista.filter(o => o.pago && o.data_pagamento && mesmoMes(new Date(o.data_pagamento), ref));
  const mesAnteriorRef = new Date(refMes.getFullYear(), refMes.getMonth() - 1, 1);
  const recebidoMes = soma(pagasNoMes(base, refMes));
  const recebidoAnterior = soma(pagasNoMes(base, mesAnteriorRef));
  const qtdPagasMes = pagasNoMes(base, refMes).length;
  const ticketMedio = qtdPagasMes ? recebidoMes / qtdPagasMes : 0;
  const variacao = recebidoAnterior > 0 ? Math.round(((recebidoMes - recebidoAnterior) / recebidoAnterior) * 100) : null;
  const aReceberLista = base.filter(ehAReceber);
  const aReceberTotal = soma(aReceberLista);
  const emExecucaoTotal = soma(base.filter(o => o.status !== 'concluida'));

  const variacaoHtml = variacao === null ? '' :
    `<span style="color:${variacao >= 0 ? 'var(--sucesso)' : 'var(--erro)'}; font-weight:700; font-size:11px;">${variacao >= 0 ? '↑' : '↓'} ${Math.abs(variacao)}% vs mês anterior</span>`;
  const kpi = (titulo, valor, cor, extra) => `
    <div style="border:1.5px solid var(--cinza-linha); border-radius:12px; padding:10px 12px;">
      <div style="font-size:11px; color:var(--cinza-texto); text-transform:uppercase; font-weight:700;">${titulo}</div>
      <div style="font-family:'Manrope',sans-serif; font-weight:800; font-size:19px; color:${cor}; margin-top:2px;">${valor}</div>
      <div style="min-height:15px;">${extra || ''}</div>
    </div>`;
  // Despesas não têm tipo de serviço: com filtro de tipo ligado, escondemos despesas/lucro pra não induzir a erro
  const mostraDespesas = tipo === 'todos' && !despesasIndisponivel;
  const despesasMes = despesas.filter(d => mesmoMes(d._data, refMes));
  const totalDespesasMes = despesasMes.reduce((s, d) => s + d._valor, 0);
  const lucroMes = recebidoMes - totalDespesasMes;
  const subKpi = (t) => `<span style="font-size:11px; color:var(--cinza-texto);">${t}</span>`;
  const kpisHtml = `
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-top:14px;">
      ${kpi('Recebido no mês', money(recebidoMes), 'var(--sucesso)', variacaoHtml)}
      ${mostraDespesas ? kpi('Despesas no mês', money(totalDespesasMes), 'var(--erro)', subKpi(despesasMes.length + ' lançamento(s)')) : ''}
      ${mostraDespesas ? kpi('Lucro no mês', money(lucroMes), lucroMes >= 0 ? 'var(--sucesso)' : 'var(--erro)', subKpi('recebido − despesas')) : ''}
      ${kpi('A receber (total)', money(aReceberTotal), 'var(--ambar-escuro)', subKpi(aReceberLista.length + ' OS concluída(s) sem pagamento'))}
      ${kpi('Ticket médio', money(ticketMedio), 'var(--escuro)', subKpi(qtdPagasMes + ' OS paga(s) no mês'))}
      ${kpi('Em execução', money(emExecucaoTotal), 'var(--cinza-texto)', subKpi('OS abertas ou em andamento'))}
    </div>`;

  // Atraso do que ainda não foi pago (conta a partir da data do serviço)
  const faixas = [
    { label: '0 a 7 dias', min: 0, max: 7, cor: 'var(--sucesso)' },
    { label: '8 a 30 dias', min: 8, max: 30, cor: 'var(--ambar-escuro)' },
    { label: 'Mais de 30 dias', min: 31, max: Infinity, cor: 'var(--erro)' }
  ].map(f => {
    const itens = aReceberLista.filter(o => { const d = diasDesde(dataExecucaoOS(o)); return d >= f.min && d <= f.max; });
    return Object.assign({}, f, { qtd: itens.length, total: soma(itens) });
  });
  const atrasoHtml = aReceberLista.length ? `
    <div class="card">
      <div class="card-titulo"><h3>A receber por tempo de espera</h3></div>
      ${faixas.map(f => `
        <div class="lista-item">
          <div class="info"><div class="titulo-item">${f.label}</div><div class="sub-item">${f.qtd} OS</div></div>
          <span style="font-weight:800; color:${f.cor}; font-family:'Manrope',sans-serif;">${money(f.total)}</span>
        </div>`).join('')}
    </div>` : '';

  // Gráfico: recebido x a receber nos últimos 6 meses (respeita o filtro de tipo)
  const meses = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(hoje.getFullYear(), hoje.getMonth() - i, 1);
    meses.push({
      label: d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', ''),
      recebido: soma(pagasNoMes(base, d)),
      aReceber: soma(base.filter(o => ehAReceber(o) && mesmoMes(dataExecucaoOS(o), d))),
      despesas: despesas.filter(x => mesmoMes(x._data, d)).reduce((acc, x) => acc + x._valor, 0)
    });
  }

  // Gráfico: faturamento do mês por tipo de serviço (respeita o filtro de status, não o de tipo)
  const osMesTodosTipos = filtro === 'a_receber'
    ? osTodas.filter(ehAReceber)
    : aplicaStatus(osTodas.filter(o => mesmoMes(dataRefMes(o), refMes)));
  const porTipo = FIN_TIPOS
    .map(t => Object.assign({}, t, { total: soma(osMesTodosTipos.filter(o => o._tipo === t.chave)) }))
    .filter(t => t.total > 0);

  let despesasHtml;
  if (despesasIndisponivel) {
    despesasHtml = `
    <div class="card">
      <div class="card-titulo"><h3>Despesas</h3></div>
      <p class="vazio">As despesas ainda não foram ativadas nesta conta. Rode o arquivo SQL de despesas no Supabase e abra esta tela de novo.</p>
    </div>`;
  } else {
    const porCategoria = FIN_DESP_CATEGORIAS
      .map(c => Object.assign({}, c, { total: despesasMes.filter(d => d.categoria === c.chave || (c.chave === 'outros' && !FIN_DESP_CATEGORIAS.some(x => x.chave === d.categoria))).reduce((acc, d) => acc + d._valor, 0) }))
      .filter(c => c.total > 0)
      .sort((a, b) => b.total - a.total);
    const categoriasHtml = porCategoria.length ? `
      <div style="margin:14px 0 6px;">
        ${porCategoria.map(c => {
          const pct = totalDespesasMes > 0 ? Math.round((c.total / totalDespesasMes) * 100) : 0;
          return `<div style="margin-bottom:9px;">
            <div style="display:flex; justify-content:space-between; font-size:12px; color:var(--cinza-texto);"><span>${esc(c.label)}</span><span>${money(c.total)} · ${pct}%</span></div>
            <div style="height:6px; border-radius:4px; background:var(--cinza-linha); margin-top:3px;"><div style="height:100%; width:${pct}%; border-radius:4px; background:${c.cor};"></div></div>
          </div>`;
        }).join('')}
      </div>` : '';
    const linhasDesp = despesasMes.length ? despesasMes.map(d => {
      const cat = finDespCategoria(d.categoria);
      const forma = FIN_DESP_FORMAS.find(f => f.chave === d.forma_pagamento);
      return `
        <div class="lista-item" style="cursor:pointer;" data-desp-editar="${esc(d.id)}">
          <div class="info">
            <div class="titulo-item">${esc(d.descricao)}</div>
            <div class="sub-item">${esc(cat.label)} · ${d._data.toLocaleDateString('pt-BR')}${forma ? ' · ' + esc(forma.label) : ''}${d.os_id ? ' · custo de OS' : ''}</div>
          </div>
          <span style="font-weight:800; color:var(--erro); font-family:'Manrope',sans-serif;">${money(d._valor)}</span>
          <div class="acoes"><button class="icon-btn perigo" data-desp-del="${esc(d.id)}" title="Excluir despesa">✕</button></div>
        </div>`;
    }).join('') : '<p class="vazio">Nenhuma despesa lançada nesse mês.</p>';
    despesasHtml = `
    <div class="card" id="despCard">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <div class="card-titulo" style="margin-bottom:0;"><h3>Despesas — <span style="text-transform:capitalize;">${esc(labelMes)}</span></h3></div>
        <button class="btn btn-secundario" id="despNovaBtn" style="width:auto; padding:6px 14px; font-size:13px; margin:0;">+ Nova</button>
      </div>
      <div style="text-align:center; margin:14px 0 4px;">
        <div style="font-size:12px; color:var(--cinza-texto); text-transform:uppercase; font-weight:600;">Total do mês</div>
        <div style="font-size:24px; font-weight:800; font-family:'Manrope',sans-serif; color:var(--erro);">${money(totalDespesasMes)}</div>
      </div>
      <div class="hidden" id="despForm" style="margin:12px 0; padding:12px; border:1.5px solid var(--cinza-linha); border-radius:12px;">
        <label>Descrição</label><input type="text" id="despDesc" placeholder="Ex.: gás R410A, gasolina, tubo de cobre">
        <label>Valor (R$)</label><input type="number" id="despValor" step="0.01" min="0" inputmode="decimal" placeholder="0,00">
        <label>Data</label><input type="date" id="despData">
        <label>Categoria</label>
        <select id="despCategoria">${FIN_DESP_CATEGORIAS.map(c => `<option value="${c.chave}">${esc(c.label)}</option>`).join('')}</select>
        <label>Forma de pagamento</label>
        <select id="despForma"><option value="">— opcional —</option>${FIN_DESP_FORMAS.map(f => `<option value="${f.chave}">${esc(f.label)}</option>`).join('')}</select>
        <label>Observações</label><input type="text" id="despObs" placeholder="Opcional">
        <div class="msg" id="despMsg"></div>
        <div class="action-row">
          <button class="btn" id="despSalvarBtn">Salvar despesa</button>
          <button class="btn btn-secundario" id="despCancelarBtn">Cancelar</button>
        </div>
      </div>
      ${categoriasHtml}
      ${linhasDesp}
    </div>`;
  }

  const filtroAtual = FINANCEIRO_FILTROS.find(f => f.chave === filtro) || FINANCEIRO_FILTROS[0];
  const tipoAtualInfo = tipo === 'todos' ? null : finTipoInfo(tipo);
  const estiloChip = (ativo) => `cursor:pointer; border:1.5px solid var(--cinza-linha); white-space:nowrap; background:${ativo ? 'var(--azul-tinta)' : 'var(--superficie)'}; color:${ativo ? 'var(--azul-escuro)' : 'var(--cinza-texto)'};`;
  const tiposVisiveis = FIN_TIPOS.filter(t => tiposComDados.has(t.chave) || t.chave === tipo);

  const linhaOS = (o) => {
    const info = finTipoInfo(o._tipo);
    const dias = diasDesde(dataExecucaoOS(o));
    const linkCobranca = ehAReceber(o) ? finLinkCobranca(o, o._tipo, dias) : null;
    const tagStatus = o.pago
      ? '<span class="status-tag status-concluido">Pago</span>'
      : (o.status === 'concluida'
        ? `<span class="status-tag status-cancelado">A receber${dias > 0 ? ' · há ' + dias + ' dia' + (dias === 1 ? '' : 's') : ''}</span>`
        : '<span class="status-tag status-agendado">Em execução</span>');
    return `
      <div class="lista-item" style="cursor:pointer;" data-kb-os="${o.id}">
        <div class="info">
          <div class="titulo-item">${esc(o.clientes ? o.clientes.nome : (o.descricao || 'Ordem de serviço'))}</div>
          <div class="sub-item"><span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:${info.cor}; margin-right:5px;"></span>${esc(info.label)} · ${money(valorDe(o))}</div>
          ${tagStatus}
        </div>
        ${ehAReceber(o) ? (linkCobranca
          ? `<a href="${linkCobranca}" target="_blank" rel="noopener" data-cobrar class="status-tag" style="background:var(--sucesso-bg); color:var(--sucesso); text-decoration:none; font-weight:700;">Cobrar</a>`
          : '<span class="sub-item" style="font-size:11px;">sem telefone</span>') : ''}
      </div>`;
  };

  conteudo.innerHTML = `
    <div class="topo" style="margin-bottom:14px;">
      <h2 style="margin:0;">Financeiro</h2>
    </div>
    <div class="card">
      <div class="cal-topo">
        <button class="icon-btn" id="btnMesAnterior">‹</button>
        <b style="text-transform:capitalize;">${esc(labelMes)}</b>
        <button class="icon-btn" id="btnMesProximo" ${mesOffset >= 0 ? 'disabled style="opacity:.3;"' : ''}>›</button>
      </div>
      ${kpisHtml}
      <div style="font-size:11px; color:var(--cinza-texto); text-transform:uppercase; font-weight:700; margin:16px 0 6px;">Situação</div>
      <div style="display:flex; gap:6px; flex-wrap:wrap;">
        ${FINANCEIRO_FILTROS.map(f => `<button class="status-tag" data-filtro="${f.chave}" style="${estiloChip(f.chave === filtro)}">${f.label}</button>`).join('')}
      </div>
      <div style="font-size:11px; color:var(--cinza-texto); text-transform:uppercase; font-weight:700; margin:14px 0 6px;">Tipo de serviço</div>
      <div style="display:flex; gap:6px; overflow-x:auto; padding-bottom:4px;">
        <button class="status-tag" data-tipo="todos" style="${estiloChip(tipo === 'todos')}">Todos</button>
        ${tiposVisiveis.map(t => `<button class="status-tag" data-tipo="${t.chave}" style="${estiloChip(t.chave === tipo)}">${esc(t.label)}</button>`).join('')}
      </div>
      <div style="margin:16px 0; text-align:center;">
        <div style="font-size:12px; color:var(--cinza-texto); text-transform:uppercase; font-weight:600;">${esc(filtroAtual.label)}${tipoAtualInfo ? ' · ' + esc(tipoAtualInfo.label) : ''} ${filtro === 'a_receber' ? '— todos os meses' : 'em ' + esc(labelMes)}</div>
        <div style="font-size:28px; font-weight:800; font-family:'Manrope',sans-serif; color:var(--escuro);">${money(totalFiltrado)}</div>
        <div style="font-size:12px; color:var(--cinza-texto);">${listaFiltrada.length} OS</div>
      </div>
      ${listaFiltrada.length ? listaFiltrada.map(linhaOS).join('') : '<p class="vazio">Nenhuma OS nesse período.</p>'}
    </div>
    ${atrasoHtml}
    ${despesasHtml}
    <div class="card">
      <div class="card-titulo"><h3>${mostraDespesas ? 'Recebido, despesas e lucro — 6 meses' : 'Recebido x a receber — 6 meses'}</h3></div>
      ${window.Chart ? '<div style="position:relative; height:220px;"><canvas id="finGraficoMeses"></canvas></div>' : '<p class="vazio">Gráfico indisponível sem conexão.</p>'}
    </div>
    <div class="card">
      <div class="card-titulo"><h3>Por tipo de serviço — ${filtro === 'a_receber' ? 'em aberto' : esc(labelMes)}</h3></div>
      ${!window.Chart ? '<p class="vazio">Gráfico indisponível sem conexão.</p>'
        : (porTipo.length ? '<div style="position:relative; height:240px;"><canvas id="finGraficoTipos"></canvas></div><p class="note" style="text-align:center; margin-top:8px;">Toque numa fatia pra filtrar por esse tipo.</p>'
          : '<p class="vazio">Sem valores nesse período.</p>')}
    </div>
    <span class="voltar-link" id="btnVoltarInicio">← Voltar pro Início</span>
  `;

  if (window.Chart) {
    const cores = finCoresGrafico();
    const elMeses = document.getElementById('finGraficoMeses');
    if (elMeses) {
      _finChartMeses = new Chart(elMeses, {
        type: 'bar',
        data: {
          labels: meses.map(m => m.label),
          datasets: [
            { label: 'Recebido', data: meses.map(m => m.recebido), backgroundColor: '#16a34a', borderRadius: 5, maxBarThickness: 28 },
            { label: 'A receber', data: meses.map(m => m.aReceber), backgroundColor: '#F2734A', borderRadius: 5, maxBarThickness: 28 }
          ].concat(mostraDespesas ? [
            { label: 'Despesas', data: meses.map(m => m.despesas), backgroundColor: '#ef4444', borderRadius: 5, maxBarThickness: 28 },
            { type: 'line', label: 'Lucro', data: meses.map(m => m.recebido - m.despesas), borderColor: '#2563eb', backgroundColor: '#2563eb', borderWidth: 2, tension: 0.3, pointRadius: 3 }
          ] : [])
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { position: 'bottom', labels: { color: cores.texto, usePointStyle: true, boxWidth: 8 } },
            tooltip: { callbacks: { label: (ctx) => ' ' + ctx.dataset.label + ': ' + money(ctx.parsed.y || 0) } }
          },
          scales: {
            x: { ticks: { color: cores.texto }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { color: cores.texto, callback: (v) => finMoedaCurta(v) }, grid: { color: cores.linha } }
          }
        }
      });
    }
    const elTipos = document.getElementById('finGraficoTipos');
    if (elTipos) {
      const totalGeral = porTipo.reduce((s, t) => s + t.total, 0) || 1;
      _finChartTipos = new Chart(elTipos, {
        type: 'doughnut',
        data: {
          labels: porTipo.map(t => t.label),
          datasets: [{ data: porTipo.map(t => t.total), backgroundColor: porTipo.map(t => t.cor), borderWidth: 2, borderColor: getComputedStyle(document.body).getPropertyValue('--superficie').trim() || '#fff' }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '58%',
          plugins: {
            legend: { position: 'bottom', labels: { color: cores.texto, usePointStyle: true, boxWidth: 8 } },
            tooltip: { callbacks: { label: (ctx) => ' ' + ctx.label + ': ' + money(ctx.parsed || 0) + ' (' + Math.round((ctx.parsed / totalGeral) * 100) + '%)' } }
          },
          onClick: (evt, els) => {
            if (els && els.length) abrirFinanceiroDetalhado(mesOffset, filtro, porTipo[els[0].index].chave);
          }
        }
      });
    }
  }

  document.getElementById('btnMesAnterior').addEventListener('click', () => abrirFinanceiroDetalhado(mesOffset - 1, filtro, tipo));
  if (mesOffset < 0) document.getElementById('btnMesProximo').addEventListener('click', () => abrirFinanceiroDetalhado(mesOffset + 1, filtro, tipo));
  conteudo.querySelectorAll('[data-filtro]').forEach(el => el.addEventListener('click', () => abrirFinanceiroDetalhado(mesOffset, el.getAttribute('data-filtro'), tipo)));
  conteudo.querySelectorAll('[data-tipo]').forEach(el => el.addEventListener('click', () => abrirFinanceiroDetalhado(mesOffset, filtro, el.getAttribute('data-tipo'))));
  // Botão "Cobrar" abre o WhatsApp sem abrir a OS por baixo
  conteudo.querySelectorAll('[data-cobrar]').forEach(el => el.addEventListener('click', (e) => e.stopPropagation()));
  if (!despesasIndisponivel) {
    let despEditandoId = null;
    const formEl = document.getElementById('despForm');
    const abrirForm = (d) => {
      despEditandoId = d ? d.id : null;
      document.getElementById('despDesc').value = d ? d.descricao : '';
      document.getElementById('despValor').value = d ? d._valor : '';
      document.getElementById('despData').value = d ? String(d.data_despesa).slice(0, 10) : finHojeISO();
      document.getElementById('despCategoria').value = d && FIN_DESP_CATEGORIAS.some(c => c.chave === d.categoria) ? d.categoria : 'material';
      document.getElementById('despForma').value = d && d.forma_pagamento ? d.forma_pagamento : '';
      document.getElementById('despObs').value = d && d.observacoes ? d.observacoes : '';
      document.getElementById('despMsg').textContent = '';
      formEl.classList.remove('hidden');
      formEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    const salvarDespesa = async () => {
      const msg = document.getElementById('despMsg');
      const descricao = document.getElementById('despDesc').value.trim();
      const valor = parseFloat(document.getElementById('despValor').value);
      const dataDesp = document.getElementById('despData').value;
      if (!descricao) { msg.className = 'msg erro'; msg.textContent = 'Informe a descrição.'; marcarCampoInvalido(document.getElementById('despDesc')); return; }
      if (!(valor > 0)) { msg.className = 'msg erro'; msg.textContent = 'Informe um valor maior que zero.'; marcarCampoInvalido(document.getElementById('despValor')); return; }
      if (!dataDesp) { msg.className = 'msg erro'; msg.textContent = 'Informe a data.'; marcarCampoInvalido(document.getElementById('despData')); return; }
      const payload = {
        empresa_id: empresaAtual.id,
        descricao,
        categoria: document.getElementById('despCategoria').value,
        valor: Math.round(valor * 100) / 100,
        data_despesa: dataDesp,
        forma_pagamento: document.getElementById('despForma').value || null,
        observacoes: document.getElementById('despObs').value.trim() || null
      };
      const { error } = despEditandoId
        ? await supabaseClient.from('despesas').update(payload).eq('id', despEditandoId)
        : await supabaseClient.from('despesas').insert(payload);
      if (error) { console.error('Erro ao salvar despesa:', error); msg.className = 'msg erro'; msg.textContent = 'Não foi possível salvar a despesa. Confira a conexão e se o SQL de despesas já foi rodado.'; return; }
      mostrarToast('Despesa salva.', 'sucesso');
      await abrirFinanceiroDetalhado(mesOffset, filtro, tipo);
    };
    document.getElementById('despNovaBtn').addEventListener('click', () => abrirForm(null));
    document.getElementById('despCancelarBtn').addEventListener('click', () => formEl.classList.add('hidden'));
    document.getElementById('despSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, salvarDespesa));
    conteudo.querySelectorAll('[data-desp-editar]').forEach(el => el.addEventListener('click', () => {
      const d = despesas.find(x => String(x.id) === el.getAttribute('data-desp-editar'));
      if (d) abrirForm(d);
    }));
    conteudo.querySelectorAll('[data-desp-del]').forEach(el => el.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!(await confirmarAcao('Excluir esta despesa? Essa ação não pode ser desfeita.', { titulo: 'Excluir despesa', textoConfirmar: 'Excluir' }))) return;
      const { data, error } = await supabaseClient.from('despesas').delete().eq('id', el.getAttribute('data-desp-del')).select('id');
      if (error || !data || !data.length) { mostrarToast('Erro ao excluir a despesa.', 'erro'); return; }
      mostrarToast('Despesa excluída.', 'sucesso');
      await abrirFinanceiroDetalhado(mesOffset, filtro, tipo);
    }));
  }
  document.getElementById('btnVoltarInicio').addEventListener('click', () => { finDestruirGraficos(); renderInicio(); });
  ligarCliquesKanban(conteudo);
}

async function irParaNovoClienteAtalho() {
  ativarTab('clientes');
  await renderClientes();
  const campo = document.getElementById('clNome');
  if (campo) campo.focus();
}

async function irParaNovaOS() {
  ativarTab('agenda');
  await renderAgenda();
  agModo = 'novaOS';
  await agAtualizarDinamico();
}

async function agRenderNovaOS(card) {
  const { data: clientes } = await supabaseClient.from('clientes').select('id,nome').eq('empresa_id', empresaAtual.id).order('nome');
  const opcoes = (clientes || []).map(c => `<option value="${c.id}">${esc(c.nome)}</option>`).join('');
  card.innerHTML = `
    <div class="voltar-link" id="novaOsVoltarBtn" style="margin-top:0;margin-bottom:10px;text-align:left;">← Voltar ao calendário</div>
    <h3 style="font-size:15px;">Nova ordem de serviço</h3>
    <p class="note" style="margin-top:-4px;">Toda OS parte de um orçamento ou contrato já salvo do cliente. Escolha o cliente pra ver as opções.</p>
    <label>Cliente</label>
    <select id="novaOsCliente"><option value="">— selecionar cliente —</option>${opcoes}</select>
    <div id="novaOsOrigens"></div>
  `;
  document.getElementById('novaOsVoltarBtn').addEventListener('click', () => { agModo = 'calendario'; agAtualizarDinamico(); });
  document.getElementById('novaOsCliente').addEventListener('change', novaOsCarregarOrigens);
}

async function novaOsCarregarOrigens() {
  const cid = document.getElementById('novaOsCliente').value;
  const container = document.getElementById('novaOsOrigens');
  if (!cid) { container.innerHTML = ''; return; }
  container.innerHTML = '<p class="vazio">Carregando orçamentos e contratos...</p>';

  const [{ data: orcamentos }, { data: contratos }] = await Promise.all([
    supabaseClient.from('orcamentos').select('id,dados,valor_total,created_at').eq('cliente_id', cid).order('created_at', { ascending: false }),
    supabaseClient.from('contratos').select('id,valor_visita,created_at,status').eq('cliente_id', cid).order('created_at', { ascending: false })
  ]);

  const itensOrcamento = (orcamentos || []).map(o => `
    <div class="lista-item" style="cursor:pointer;" data-nova-os-orcamento="${o.id}">
      <div class="info">
        <div class="titulo-item">${esc((o.dados && o.dados.numero) || 'Orçamento')} · ${money(o.valor_total || 0)}</div>
        <div class="sub-item">${new Date(o.created_at).toLocaleDateString('pt-BR')} · Orçamento avulso</div>
      </div>
    </div>`).join('');

  const itensContrato = (contratos || []).map(c => `
    <div class="lista-item" style="cursor:pointer;" data-nova-os-contrato="${c.id}">
      <div class="info">
        <div class="titulo-item">Contrato de manutenção · ${money(c.valor_visita || 0)}/visita</div>
        <div class="sub-item">${new Date(c.created_at).toLocaleDateString('pt-BR')}</div>
      </div>
    </div>`).join('');

  if (!itensOrcamento && !itensContrato) {
    container.innerHTML = `<p class="vazio">Este cliente ainda não tem orçamento ou contrato salvo. Crie um na aba Orçamento ou Contrato primeiro, vinculado a ele.</p>`;
    return;
  }

  container.innerHTML = `
    ${itensOrcamento ? `<label style="margin-top:16px;">Orçamentos salvos</label>${itensOrcamento}` : ''}
    ${itensContrato ? `<label style="margin-top:16px;">Contratos salvos</label>${itensContrato}` : ''}
  `;
  container.querySelectorAll('[data-nova-os-orcamento]').forEach(el => {
    el.addEventListener('click', () => osAbrirComContexto({ orcamentoId: el.getAttribute('data-nova-os-orcamento') }));
  });
  container.querySelectorAll('[data-nova-os-contrato]').forEach(el => {
    el.addEventListener('click', () => osAbrirComContexto({ contratoId: el.getAttribute('data-nova-os-contrato') }));
  });
}

/* ===================== INÍCIO (DASHBOARD) FIM ===================== */

/* ===================== CLIENTES ===================== */
let clientesCache = [];

async function renderClientes() {
  const conteudo = document.getElementById("conteudo");
  const desktop = modoVisualAtual === 'desktop';
  conteudo.innerHTML = `
    <div id="clAvisoLimite"></div>
    <button class="btn" id="clAbrirFormBtn">+ Novo cliente</button>
    <div class="card hidden" id="clFormCard">
      <h3>Novo cliente</h3>
      <label>Nome</label><input type="text" id="clNome" placeholder="Nome do cliente">
      <label>Telefone</label><input type="text" id="clTelefone" placeholder="(18) 99999-9999">
      <label>E-mail</label><input type="text" id="clEmail" placeholder="cliente@email.com">
      <label>Endereço</label><input type="text" id="clEndereco" placeholder="Rua, número, bairro, cidade">
      <label>Observações</label><input type="text" id="clObs" placeholder="Opcional">
      <label>Classificação</label>
      ${clClasseSelectHtml('clClasse', '')}
      <label>Intervalo de retorno (manutenção)</label>
      <select id="clIntervalo">
        <option value="">Não controlar</option>
        <option value="30">A cada 30 dias</option>
        <option value="60">A cada 60 dias</option>
        <option value="90">A cada 90 dias</option>
        <option value="180">A cada 6 meses</option>
        <option value="365">A cada 12 meses</option>
      </select>
      <div class="msg" id="clMsg"></div>
      <button class="btn" id="clSalvarBtn">Salvar cliente</button>
    </div>
    ${desktop ? `
    <div class="split-view">
      <div class="split-lista">
        <input type="text" id="clBusca" placeholder="Buscar por nome, telefone ou e-mail...">
        <div id="clLista" style="margin-top:12px;"><p class="vazio">Carregando...</p></div>
      </div>
      <div class="split-detalhe" id="clDetalhePainel">
        <p class="vazio">Selecione um cliente à esquerda pra ver os detalhes.</p>
      </div>
    </div>
    ` : `
    <div class="card">
      <h3>Clientes cadastrados</h3>
      <input type="text" id="clBusca" placeholder="Buscar por nome, telefone ou e-mail...">
      <div id="clLista" style="margin-top:12px;"><p class="vazio">Carregando...</p></div>
    </div>
    `}
  `;
  document.getElementById("clAbrirFormBtn").addEventListener("click", () => {
    document.getElementById("clFormCard").classList.remove("hidden");
    document.getElementById("clAbrirFormBtn").classList.add("hidden");
    document.getElementById("clNome").focus();
  });
  document.getElementById("clSalvarBtn").addEventListener("click", (e) => comCarregamento(e.currentTarget, clSalvarNovo));
  document.getElementById("clBusca").addEventListener("input", (e) => clRenderLista(e.target.value.trim().toLowerCase()));
  await clCarregarLista();
}

const LIMITE_CLIENTES_GRATIS = 10;
const AVISO_CLIENTES_GRATIS = 8;

async function cancelarAssinatura() {
  const msg = document.getElementById('msgCancelarAssinatura');
  const aviso = (t, ok) => { if (msg) { msg.className = 'msg ' + (ok ? 'ok' : 'erro'); msg.textContent = t; } };
  if (!navigator.onLine) { aviso('Sem internet. Conecte-se para cancelar a assinatura.', false); return; }
  const ate = empresaAtual.assinatura_expira_em ? new Date(empresaAtual.assinatura_expira_em).toLocaleDateString('pt-BR') : null;
  const confirmou = await confirmarAcao(
    'Você não será mais cobrado' + (ate ? ' e continua com acesso até ' + ate + ', o fim do período que já pagou' : '') +
    '. Seus dados NÃO são apagados e ficam guardados caso você volte. Recomendamos baixar um backup em Ajustes → Dados e backup. Deseja cancelar a assinatura?',
    { titulo: 'Cancelar assinatura', textoConfirmar: 'Sim, cancelar assinatura' }
  );
  if (!confirmou) return;
  const botao = document.getElementById('btnCancelarAssinatura');
  if (botao) botao.disabled = true;
  aviso('Cancelando...', true);
  try {
    const { data, error } = await supabaseClient.functions.invoke('cancelar-assinatura', { body: {} });
    if (error) {
      let corpo = null;
      try { corpo = await error.context?.json(); } catch (_) { /* sem corpo JSON */ }
      throw new Error((corpo && corpo.error) || error.message);
    }
    if (!data || data.error || !data.ok) throw new Error((data && data.error) || 'Não foi possível cancelar.');
    Object.assign(empresaAtual, data.empresa || {});
    mostrarToast('Assinatura cancelada. Não haverá novas cobranças.', 'sucesso');
    renderStatusAssinatura();
  } catch (e) {
    if (botao) botao.disabled = false;
    aviso('Erro ao cancelar: ' + e.message + ' Se persistir, use Ajustes → Ajuda → Solicitar ajuda.', false);
    if (window.registrarErro) window.registrarErro(e, 'cancelarAssinatura');
  }
}

function planoEfetivo() {
  if (empresaAtual.cortesia) return 'completo';
  const plano = empresaAtual.plano || 'gratis';
  if (plano === 'gratis') return 'gratis';
  // Sem assinatura ativa (pendente/atrasada/cancelada), o acesso cai pro Essencial
  return acessoPagoVigente() ? plano : 'basico';
}

function atualizarAvisoLimiteClientes() {
  const avisoEl = document.getElementById('clAvisoLimite');
  const formBtn = document.getElementById('clAbrirFormBtn');
  if (!avisoEl) return;

  if (planoEfetivo() !== 'gratis') { avisoEl.innerHTML = ''; if (formBtn) formBtn.classList.remove('hidden'); return; }

  const total = clientesCache.length;
  if (total >= LIMITE_CLIENTES_GRATIS) {
    avisoEl.innerHTML = `
      <div class="card" style="border-color:var(--erro); background:#fef2f2;">
        <b style="color:#b91c1c;">Limite do plano grátis atingido (${LIMITE_CLIENTES_GRATIS} clientes)</b>
        <p class="note" style="margin-top:6px;">Pra cadastrar novos clientes, assine o Essencial ou o Completo.</p>
        <button class="btn" onclick="mostrarAba('config')">Ver planos</button>
      </div>`;
    if (formBtn) formBtn.classList.add('hidden');
  } else if (total >= AVISO_CLIENTES_GRATIS) {
    avisoEl.innerHTML = `
      <div class="card" style="border-color:var(--ambar); background:#fffbeb;">
        <b style="color:var(--ambar-escuro);">Você já tem ${total} de ${LIMITE_CLIENTES_GRATIS} clientes do plano grátis</b>
        <p class="note" style="margin-top:6px;">Quando atingir o limite, não vai dar pra cadastrar clientes novos. Que tal assinar o Essencial ou o Completo?</p>
        <button class="btn btn-secundario" onclick="mostrarAba('config')">Ver planos</button>
      </div>`;
    if (formBtn) formBtn.classList.remove('hidden');
  } else {
    avisoEl.innerHTML = '';
    if (formBtn) formBtn.classList.remove('hidden');
  }
}

async function clCarregarLista() {
  const { data, error } = await supabaseClient.from("clientes").select("*").eq("empresa_id", empresaAtual.id).order("nome");
  if (error) { document.getElementById("clLista").innerHTML = '<p class="msg erro">Erro ao carregar clientes.</p>'; return; }
  clientesCache = data;
  clRenderLista('');
  atualizarAvisoLimiteClientes();
}

const CL_CLASSES = {
  verde: { emoji: '🟢', label: 'Cliente normal' },
  amarelo: { emoji: '🟡', label: 'Cliente difícil' },
  vermelho: { emoji: '🔴', label: 'Cliente demitido' }
};
function clBolinha(classe) { return CL_CLASSES[classe] ? CL_CLASSES[classe].emoji : ''; }
function clClasseSelectHtml(id, atual) {
  return `<select id="${id}">
    <option value="">Sem classificação</option>
    ${Object.entries(CL_CLASSES).map(([k, v]) => `<option value="${k}" ${atual === k ? 'selected' : ''}>${v.emoji} ${v.label}</option>`).join('')}
  </select>`;
}

function clRenderLista(termo) {
  const listaEl = document.getElementById("clLista");
  const filtrados = !termo ? clientesCache : clientesCache.filter(c =>
    (c.nome || '').toLowerCase().includes(termo) ||
    (c.telefone || '').toLowerCase().includes(termo) ||
    (c.email || '').toLowerCase().includes(termo)
  );
  if (!clientesCache.length) { listaEl.innerHTML = '<p class="vazio">Nenhum cliente cadastrado ainda.</p>'; return; }
  if (!filtrados.length) { listaEl.innerHTML = '<p class="vazio">Nenhum cliente encontrado.</p>'; return; }
  listaEl.innerHTML = filtrados.map(c => `
    <div class="lista-item" style="cursor:pointer;" data-ver-cliente="${c.id}">
      <div class="info">
        <div class="titulo-item">${clBolinha(c.classificacao) ? clBolinha(c.classificacao) + ' ' : ''}${esc(c.nome)}</div>
        <div class="sub-item">${esc([c.telefone, c.email].filter(Boolean).join(' · ') || '—')}</div>
        ${c.endereco ? `<div class="sub-item">${esc(c.endereco)}</div>` : ''}
      </div>
      <div class="acoes">
        <button class="icon-btn perigo" data-del-cliente="${c.id}">✕</button>
      </div>
    </div>
  `).join('');
  listaEl.querySelectorAll('[data-ver-cliente]').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('[data-del-cliente]')) return;
      clVerDetalhes(item.getAttribute('data-ver-cliente'));
    });
  });
  listaEl.querySelectorAll('[data-del-cliente]').forEach(btn => {
    btn.addEventListener('click', (e) => { e.stopPropagation(); comCarregamento(e.currentTarget, () => clExcluir(btn.getAttribute('data-del-cliente')), ''); });
  });
}

async function clVerDetalhes(id) {
  const cliente = clientesCache.find(c => c.id === id);
  if (!cliente) return;
  const painelLateral = modoVisualAtual === 'desktop' && document.getElementById('clDetalhePainel');
  const conteudo = painelLateral || document.getElementById("conteudo");
  conteudo.innerHTML = `<div class="card"><p class="vazio">Carregando...</p></div>`;
  if (painelLateral) {
    document.querySelectorAll('#clLista [data-ver-cliente]').forEach(el => el.classList.toggle('selecionado', el.getAttribute('data-ver-cliente') === id));
  }

  const [{ data: orcamentos }, { data: agendaItens }, { data: osItens }, { data: contratosItens }, { data: equipamentosItens }] = await Promise.all([
    supabaseClient.from('orcamentos').select('*').eq('cliente_id', id).order('created_at', { ascending: false }),
    supabaseClient.from('agenda').select('*').eq('cliente_id', id).order('data_hora', { ascending: false }),
    supabaseClient.from('ordens_servico').select('*').eq('cliente_id', id).order('created_at', { ascending: false }),
    supabaseClient.from('contratos').select('*').eq('cliente_id', id).order('created_at', { ascending: false }),
    supabaseClient.from('equipamentos').select('*').eq('cliente_id', id).order('created_at', { ascending: false })
  ]);

  const orcamentosHtml = (orcamentos && orcamentos.length)
    ? orcamentos.map(o => `
        <div class="lista-item" style="cursor:pointer;" data-ver-orcamento="${o.id}">
          <div class="info">
            <div class="titulo-item">${esc((o.dados && o.dados.numero) || 'Orçamento')} · ${money(o.valor_total || 0)}</div>
            <div class="sub-item">${new Date(o.created_at).toLocaleDateString('pt-BR')} · ${o.tipo === 'avulso' ? 'Orçamento avulso' : o.tipo}</div>
          </div>
        </div>`).join('')
    : '<p class="vazio">Nenhum orçamento salvo ainda.</p>';

  const agendaHtml = (agendaItens && agendaItens.length)
    ? agendaItens.map(a => `
        <div class="lista-item" style="cursor:pointer;" data-abrir-compromisso="${a.id}">
          <div class="info">
            <div class="titulo-item">${esc(a.titulo)}</div>
            <div class="sub-item">${agFormatarData(a.data_hora)} · ${agTipoLabel(a.tipo)}</div>
            <span class="status-tag status-${a.status}">${a.status}</span>
          </div>
        </div>`).join('')
    : '<p class="vazio">Nenhum compromisso registrado ainda.</p>';

  const osStatusLabel = { aberta: 'Aberta', em_andamento: 'Em andamento', concluida: 'Concluída' };
  const formaPagamentoLabel = { dinheiro: 'Dinheiro', pix: 'PIX', debito: 'Débito', credito: 'Crédito', transferencia: 'Transferência', boleto: 'Boleto', combinar: 'A combinar' };
  const osHtml = (osItens && osItens.length)
    ? osItens.map(o => `
        <div class="lista-item" style="cursor:pointer;" data-abrir-os="${o.id}">
          <div class="info">
            <div class="titulo-item">${esc(o.descricao || 'Ordem de serviço')} · ${money(o.valor || 0)}</div>
            <div class="sub-item">${new Date(o.created_at).toLocaleDateString('pt-BR')}</div>
            <span class="status-tag status-${o.status === 'concluida' ? 'concluido' : 'agendado'}">${osStatusLabel[o.status] || o.status}</span>
            ${o.pago ? `<span class="status-tag status-concluido" style="margin-left:4px;">Pago · ${formaPagamentoLabel[o.forma_pagamento] || o.forma_pagamento || ''}</span>` : (o.status === 'concluida' ? '<span class="status-tag status-cancelado" style="margin-left:4px;">A receber</span>' : '')}
          </div>
        </div>`).join('')
    : '<p class="vazio">Nenhuma ordem de serviço registrada ainda.</p>';

  const ctStatusLabel = { rascunho: 'Rascunho', ativo: 'Ativo', expirado: 'Expirado', cancelado: 'Cancelado' };
  const contratosHtml = (contratosItens && contratosItens.length)
    ? contratosItens.map(c => `
        <div class="lista-item">
          <div class="info">
            <div class="titulo-item">Contrato de manutenção · ${money(c.valor_visita || 0)}/visita</div>
            <div class="sub-item">${new Date(c.created_at).toLocaleDateString('pt-BR')} · ${ctStatusLabel[c.status] || c.status}</div>
          </div>
          <div class="acoes"><button class="icon-btn perigo" data-del-contrato="${c.id}">✕</button></div>
        </div>`).join('')
    : '<p class="vazio">Nenhum contrato registrado ainda.</p>';

  const equipamentosHtml = (equipamentosItens && equipamentosItens.length)
    ? equipamentosItens.map(eq => `
        <div class="lista-item" style="cursor:pointer;" data-ver-equipamento="${eq.id}">
          <div class="info">
            <div class="titulo-item">${esc(eqTipoLabel(eq.tipo))}${eq.marca ? ' · ' + esc(eq.marca) : ''}${eq.modelo ? ' ' + esc(eq.modelo) : ''}</div>
            <div class="sub-item">${[eq.capacidade_btu ? esc(eq.capacidade_btu) + ' BTU' : null, eq.local_instalacao ? esc(eq.local_instalacao) : null, eq.numero_serie ? 'Série ' + esc(eq.numero_serie) : null].filter(Boolean).join(' · ') || '—'}</div>
            <span class="status-tag status-${eq.ativo ? 'concluido' : 'cancelado'}">${eq.ativo ? 'Ativo' : 'Inativo'}</span>
          </div>
          <div class="acoes">
            <button class="icon-btn" data-toggle-equip="${eq.id}" data-ativo="${eq.ativo}" title="${eq.ativo ? 'Desativar' : 'Reativar'}">
              ${eq.ativo
                ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.9" y1="4.9" x2="19.1" y2="19.1"/></svg>'
                : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'}
            </button>
            <button class="icon-btn perigo" data-del-equip="${eq.id}" title="Excluir equipamento">✕</button>
          </div>
        </div>`).join('')
    : '<p class="vazio">Nenhum equipamento cadastrado ainda.</p>';

  conteudo.innerHTML = `
    <div class="card" id="clDadosCard">
      <div style="display:flex; justify-content:space-between; align-items:flex-start;">
        <div style="flex:1;">
          <h3>${clBolinha(cliente.classificacao) ? clBolinha(cliente.classificacao) + ' ' : ''}${esc(cliente.nome)}</h3>
          ${CL_CLASSES[cliente.classificacao] ? `<div class="sub-item" style="font-weight:600;">${CL_CLASSES[cliente.classificacao].label}</div>` : ''}
          <div class="sub-item">${esc([cliente.telefone, cliente.email].filter(Boolean).join(' · ') || '—')}</div>
          ${cliente.endereco ? `<div class="sub-item">${esc(cliente.endereco)}</div>` : ''}
          ${cliente.observacoes ? `<div class="sub-item" style="margin-top:6px;">${esc(cliente.observacoes)}</div>` : ''}
        </div>
        <button class="icon-btn" id="clEditarBtn" title="Editar dados">✎</button>
      </div>
    </div>
    <div class="card">
      <h3>Controle de visitas</h3>
      <label>Intervalo de retorno (manutenção)</label>
      <select id="clIntervaloEdit">
        <option value="">Não controlar</option>
        <option value="30">A cada 30 dias</option>
        <option value="60">A cada 60 dias</option>
        <option value="90">A cada 90 dias</option>
        <option value="180">A cada 6 meses</option>
        <option value="365">A cada 12 meses</option>
      </select>
      <div class="msg" id="clIntervaloMsg"></div>
      <div class="sub-item" id="clProximaVisita" style="margin-top:10px;"></div>
    </div>
    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h3>Equipamentos</h3>
        <button class="btn btn-secundario" id="eqAbrirFormBtn" style="width:auto; padding:6px 14px; font-size:13px; margin:0;">+ Novo equipamento</button>
      </div>
      <div class="hidden" id="eqFormCard" style="margin-top:14px;">
        <label>Tipo</label>
        <select id="eqTipo">${EQ_TIPOS.map(t => `<option value="${t.id}">${esc(t.label)}</option>`).join('')}</select>
        <div class="grid2">
          <div class="field"><label>Marca</label><input type="text" id="eqMarca" placeholder="Ex: LG, Springer..."></div>
          <div class="field"><label>Modelo</label><input type="text" id="eqModelo" placeholder="Opcional"></div>
        </div>
        <div class="grid2">
          <div class="field"><label>Capacidade (BTU)</label><input type="text" id="eqBtu" placeholder="Ex: 9000"></div>
          <div class="field"><label>Local de instalação</label><input type="text" id="eqLocal" placeholder="Ex: Sala, Quarto 1..."></div>
        </div>
        <div class="grid2">
          <div class="field"><label>Número de série</label><input type="text" id="eqSerie" placeholder="Opcional"></div>
          <div class="field"><label>Número de patrimônio</label><input type="text" id="eqPatrimonio" placeholder="Opcional"></div>
        </div>
        <label>Data de instalação</label><input type="date" id="eqDataInstalacao">
        <label>Observações</label><input type="text" id="eqObs" placeholder="Opcional">
        <div class="checkbox-row"><input type="checkbox" id="eqAtivo" checked><label>Equipamento ativo</label></div>
        <div class="msg" id="eqMsg"></div>
        <div class="action-row">
          <button class="btn" id="eqSalvarBtn">Salvar equipamento</button>
          <button class="btn btn-secundario" id="eqCancelarFormBtn">Cancelar</button>
        </div>
      </div>
      <div id="eqLista" style="margin-top:12px;">${equipamentosHtml}</div>
    </div>
    <div class="card">
      <h3>Orçamentos</h3>
      ${orcamentosHtml}
    </div>
    <div class="card">
      <h3>Ordens de serviço</h3>
      ${osHtml}
    </div>
    <div class="card">
      <h3>Contratos</h3>
      ${contratosHtml}
    </div>
    <div class="card">
      <h3>Agenda</h3>
      ${agendaHtml}
    </div>
    <div class="voltar-link ${painelLateral ? 'hidden' : ''}" id="clVoltarBtn">← Voltar para a lista de clientes</div>
  `;
  document.getElementById('clVoltarBtn').addEventListener('click', renderClientes);
  document.getElementById('clEditarBtn').addEventListener('click', () => clMostrarEdicao(cliente));
  conteudo.querySelectorAll('[data-ver-orcamento]').forEach(el => {
    el.addEventListener('click', () => clVerOrcamento(el.getAttribute('data-ver-orcamento'), id));
  });
  conteudo.querySelectorAll('[data-abrir-compromisso]').forEach(el => {
    el.addEventListener('click', () => clAbrirAgendaItem(el.getAttribute('data-abrir-compromisso')));
  });
  conteudo.querySelectorAll('[data-abrir-os]').forEach(el => {
    el.addEventListener('click', () => osAbrirComContexto({ osId: el.getAttribute('data-abrir-os') }));
  });
  conteudo.querySelectorAll('[data-del-contrato]').forEach(el => {
    el.addEventListener('click', (e) => comCarregamento(e.currentTarget, () => ctExcluirContrato(el.getAttribute('data-del-contrato'), id), ''));
  });

  document.getElementById('eqAbrirFormBtn').addEventListener('click', () => {
    document.getElementById('eqFormCard').classList.remove('hidden');
    document.getElementById('eqAbrirFormBtn').classList.add('hidden');
    document.getElementById('eqTipo').focus();
  });
  document.getElementById('eqCancelarFormBtn').addEventListener('click', () => clVerDetalhes(id));
  document.getElementById('eqSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, () => eqSalvarNovo(id)));
  conteudo.querySelectorAll('[data-ver-equipamento]').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.closest('[data-toggle-equip],[data-del-equip]')) return;
      eqVerDetalhes(item.getAttribute('data-ver-equipamento'));
    });
  });
  conteudo.querySelectorAll('[data-toggle-equip]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await eqToggleAtivo(btn.getAttribute('data-toggle-equip'), btn.getAttribute('data-ativo') === 'true');
      await clVerDetalhes(id);
    });
  });
  conteudo.querySelectorAll('[data-del-equip]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const excluiu = await eqExcluir(btn.getAttribute('data-del-equip'));
      if (excluiu) await clVerDetalhes(id);
    });
  });

  const selIntervalo = document.getElementById('clIntervaloEdit');
  selIntervalo.value = cliente.intervalo_retorno_dias ? String(cliente.intervalo_retorno_dias) : '';
  clAtualizarProximaVisita(cliente, agendaItens);
  selIntervalo.addEventListener('change', async () => {
    const msgEl = document.getElementById('clIntervaloMsg');
    const novoValor = selIntervalo.value ? parseInt(selIntervalo.value) : null;
    const { error } = await supabaseClient.from('clientes').update({ intervalo_retorno_dias: novoValor }).eq('id', id);
    if (error) { msgEl.className = 'msg erro'; msgEl.textContent = 'Erro ao salvar.'; return; }
    cliente.intervalo_retorno_dias = novoValor;
    const idxCache = clientesCache.findIndex(c => c.id === id);
    if (idxCache >= 0) clientesCache[idxCache].intervalo_retorno_dias = novoValor;
    msgEl.className = 'msg ok'; msgEl.textContent = 'Salvo!';
    clAtualizarProximaVisita(cliente, agendaItens);
  });
}

function clMostrarEdicao(cliente) {
  const card = document.getElementById('clDadosCard');
  card.innerHTML = `
    <h3>Editar cliente</h3>
    <label>Nome</label><input type="text" id="clEditNome" value="${esc(cliente.nome)}">
    <label>Telefone</label><input type="text" id="clEditTelefone" value="${esc(cliente.telefone || '')}">
    <label>E-mail</label><input type="text" id="clEditEmail" value="${esc(cliente.email || '')}">
    <label>Endereço</label><input type="text" id="clEditEndereco" value="${esc(cliente.endereco || '')}">
    <label>Observações</label><input type="text" id="clEditObs" value="${esc(cliente.observacoes || '')}">
    <label>Classificação</label>
    ${clClasseSelectHtml('clEditClasse', cliente.classificacao || '')}
    <div class="msg" id="clEditMsg"></div>
    <div class="action-row">
      <button class="btn" id="clEditSalvarBtn">Salvar</button>
      <button class="btn btn-secundario" id="clEditCancelarBtn">Cancelar</button>
    </div>
  `;
  document.getElementById('clEditSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, () => clSalvarEdicao(cliente.id)));
  document.getElementById('clEditCancelarBtn').addEventListener('click', () => clVerDetalhes(cliente.id));
}

async function clSalvarEdicao(id) {
  const msg = document.getElementById('clEditMsg');
  const nome = document.getElementById('clEditNome').value.trim();
  if (!nome) { msg.className = 'msg erro'; msg.textContent = 'O nome não pode ficar vazio.'; return; }
  const { error } = await supabaseClient.from('clientes').update({
    nome,
    telefone: document.getElementById('clEditTelefone').value.trim(),
    email: document.getElementById('clEditEmail').value.trim(),
    endereco: document.getElementById('clEditEndereco').value.trim(),
    observacoes: document.getElementById('clEditObs').value.trim(),
    classificacao: document.getElementById('clEditClasse').value || null
  }).eq('id', id);
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar.'; return; }
  const idxCache = clientesCache.findIndex(c => c.id === id);
  if (idxCache >= 0) Object.assign(clientesCache[idxCache], { nome, telefone: document.getElementById('clEditTelefone').value.trim(), email: document.getElementById('clEditEmail').value.trim(), endereco: document.getElementById('clEditEndereco').value.trim(), observacoes: document.getElementById('clEditObs').value.trim(), classificacao: document.getElementById('clEditClasse').value || null });
  await clVerDetalhes(id);
}

async function ctExcluirContrato(contratoId, clienteId) {
  if (!(await confirmarAcao('Excluir este contrato? Essa ação não pode ser desfeita.'))) return;
  const { error } = await supabaseClient.from('contratos').delete().eq('id', contratoId);
  if (error) { mostrarToast('Erro ao excluir contrato.', 'erro'); return; }
  await clVerDetalhes(clienteId);
}

function clAtualizarProximaVisita(cliente, agendaItens) {
  const el = document.getElementById('clProximaVisita');
  if (!cliente.intervalo_retorno_dias) { el.textContent = ''; return; }
  const concluidas = (agendaItens || []).filter(a => a.status === 'concluido');
  if (!concluidas.length) { el.textContent = 'Ainda sem visita concluída registrada — a contagem começa após a primeira.'; return; }
  const ultima = new Date(concluidas[0].data_hora);
  const proxima = new Date(ultima);
  proxima.setDate(proxima.getDate() + cliente.intervalo_retorno_dias);
  const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
  const diffDias = Math.round((proxima - hoje) / 86400000);
  const dataFmt = proxima.toLocaleDateString('pt-BR');
  if (diffDias < 0) el.innerHTML = `<span class="status-tag status-cancelado">Vencida há ${Math.abs(diffDias)} dia(s)</span> próxima visita prevista: ${dataFmt}`;
  else if (diffDias === 0) el.innerHTML = `<span class="status-tag status-agendado">Hoje</span> próxima visita prevista: ${dataFmt}`;
  else el.innerHTML = `Última visita: ${ultima.toLocaleDateString('pt-BR')} · próxima prevista: ${dataFmt} (em ${diffDias} dias)`;
}

// Monta os dados do PDF a partir de um orçamento já salvo (sem depender da calculadora aberta)
function avDadosPDFSalvo(orc) {
  const dados = orc.dados || {};
  const cfg = construirConfigEstruturado(empresaAtual.precos.config);
  let itens, total, avisoPreco = false;
  if (Array.isArray(dados.itensCalc) && dados.itensCalc.length) {
    itens = dados.itensCalc.map(i => ({ titulo: i.titulo, detalhe: i.detalhe, valor: money(i.valor) }));
    total = orc.valor_total || dados.itensCalc.reduce((t, i) => t + (i.valor || 0), 0);
  } else {
    // orçamento salvo antes do PDF da ficha: recalcula com a tabela de preços atual
    let soma = 0;
    itens = (dados.items || []).map(it => { const dd = avItemDescricaoCliente(it); const v = avCalcItem(it, cfg).total; soma += v; return { titulo: dd.titulo, detalhe: dd.detalhe, valor: money(v) }; });
    total = soma;
    avisoPreco = Math.abs(soma - (orc.valor_total || 0)) > 0.01;
  }
  let descontoValor = 0, descontoPct = 0;
  if (dados.desconto) {
    const v = parseFloat(dados.desconto.valor) || 0;
    if (dados.desconto.tipo === 'percentual') { descontoPct = v; descontoValor = total * (v / 100); }
    else { descontoValor = v; descontoPct = total > 0 ? (v / total) * 100 : 0; }
    if (descontoValor > total) descontoValor = total;
    descontoPct = Math.round(descontoPct * 100) / 100;
  }
  const validade = parseInt(dados.validadeDias) || 7;
  const emitidoRaw = dados.emitidoEm || orc.created_at;
  const emitido = emitidoRaw && !isNaN(new Date(emitidoRaw)) ? new Date(emitidoRaw) : new Date();
  const validadeAte = new Date(emitido.getTime() + validade * 86400000);
  return {
    avisoPreco, totalSalvo: orc.valor_total || 0, totalAtual: total,
    d: {
      nome: orc.nome_cliente || '', numero: dados.numero || 'Orçamento', itens, validade,
      emitidoFmt: emitido.toLocaleDateString('pt-BR'), validadeAteFmt: validadeAte.toLocaleDateString('pt-BR'),
      temDesconto: descontoValor > 0, totalFormatado: money(total), totalComDescontoFormatado: money(total - descontoValor),
      descontoFormatado: money(descontoValor), descontoPercentual: descontoPct
    }
  };
}

async function clVerOrcamento(orcamentoId, clienteId) {
  const conteudo = document.getElementById("conteudo");
  conteudo.innerHTML = '<div class="card"><p class="vazio">Carregando...</p></div>';
  const { data: orc, error } = await supabaseClient.from('orcamentos').select('*').eq('id', orcamentoId).single();
  if (error || !orc) { conteudo.innerHTML = '<div class="card"><p class="msg erro">Não foi possível carregar o orçamento.</p></div>'; return; }

  const { data: osVinc } = await supabaseClient.from('ordens_servico').select('id,status').eq('orcamento_id', orcamentoId).maybeSingle();
  const osConcluida = !!(osVinc && osVinc.status === 'concluida');
  const itens = (orc.dados && orc.dados.items) || [];
  const itensHtml = itens.length
    ? itens.map(it => {
        const d = avItemDescricaoCliente(it);
        return `<div class="lista-item"><div class="info"><div class="titulo-item">${esc(d.titulo)}</div><div class="sub-item">${esc(d.detalhe)}</div></div></div>`;
      }).join('')
    : '<p class="vazio">Sem detalhes de itens salvos.</p>';

  conteudo.innerHTML = `
    <div class="card">
      <h3>${esc((orc.dados && orc.dados.numero) || 'Orçamento')}</h3>
      <div class="sub-item">${new Date(orc.created_at).toLocaleDateString('pt-BR')}</div>
      <div class="item-subtotal" style="margin-top:10px;"><span>Valor total</span><b>${money(orc.valor_total || 0)}</b></div>
    </div>
    <div class="card"><h3>Itens</h3>${itensHtml}</div>
    ${osConcluida
      ? '<p class="note">Este orçamento não pode mais ser editado porque a Ordem de Serviço dele já foi concluída.</p>'
      : '<button class="btn" id="orcEditarBtn">Editar orçamento</button>'}
    <button class="btn btn-secundario" id="orcPdfBtn">Gerar PDF do orçamento</button>
    <button class="btn btn-ambar" id="orcCriarOSBtn">Transformar em Ordem de Serviço</button>
    <button class="btn btn-secundario" id="orcExcluirBtn" style="color:var(--erro); border-color:var(--erro);">Excluir este orçamento</button>
    <div class="voltar-link" id="orcVoltarBtn">← Voltar para o cliente</div>
  `;
  document.getElementById('orcVoltarBtn').addEventListener('click', () => clVerDetalhes(clienteId));
  const orcEditarBtn = document.getElementById('orcEditarBtn');
  if (orcEditarBtn) orcEditarBtn.addEventListener('click', () => orcEditar(orcamentoId, clienteId));
  document.getElementById('orcPdfBtn').addEventListener('click', () => {
    const r = avDadosPDFSalvo(orc);
    if (r.avisoPreco && !window.confirm('Sua tabela de preços mudou desde que este orçamento foi salvo. O PDF mostraria ' + money(r.totalAtual) + ' em vez de ' + money(r.totalSalvo) + '. Gerar mesmo assim?')) return;
    const url = URL.createObjectURL(new Blob([avBuildStandaloneHTML(r.d)], { type: 'text/html' }));
    const win = window.open(url, '_blank');
    if (!win) mostrarToast('O navegador bloqueou a nova aba. Permita pop-ups para este site e tente novamente.', 'erro');
  });
  document.getElementById('orcCriarOSBtn').addEventListener('click', () => osAbrirComContexto({ agendaId: null, orcamentoId }));
  document.getElementById('orcExcluirBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, () => orcExcluir(orcamentoId, clienteId), 'Excluindo...'));
}

async function orcExcluir(orcamentoId, clienteId) {
  if (!(await confirmarAcao('Excluir este orçamento? Se houver uma Ordem de Serviço vinculada a ele, ela deixará de estar associada a este orçamento, mas não será apagada. Essa ação não pode ser desfeita.'))) return;
  await supabaseClient.from('ordens_servico').update({ orcamento_id: null }).eq('orcamento_id', orcamentoId);
  const { error } = await supabaseClient.from('orcamentos').delete().eq('id', orcamentoId);
  if (error) { mostrarToast('Erro ao excluir orçamento.', 'erro'); return; }
  await clVerDetalhes(clienteId);
}

async function irParaFichaCliente(clienteId) {
  if (!clienteId) return;
  ativarTab('clientes');
  await renderClientes();
  await clVerDetalhes(clienteId);
}

async function clAbrirAgendaItem(agendaId) {
  ativarTab('agenda');
  await renderAgenda();
  agAgendaSelecionadaId = agendaId;
  agModo = 'compromisso';
  await agAtualizarDinamico();
}

async function osAbrirComContexto(ctx) {
  ativarTab('agenda');
  await renderAgenda();
  osContexto = ctx;
  agModo = 'os';
  await agAtualizarDinamico();
}

async function clSalvarNovo() {
  const nome = document.getElementById('clNome').value.trim();
  const msg = document.getElementById('clMsg');
  if (!nome) { msg.className = 'msg erro'; msg.textContent = 'Digite o nome do cliente.'; marcarCampoInvalido(document.getElementById('clNome')); return; }
  if (planoEfetivo() === 'gratis' && clientesCache.length >= LIMITE_CLIENTES_GRATIS) {
    msg.className = 'msg erro';
    msg.textContent = `O plano grátis permite até ${LIMITE_CLIENTES_GRATIS} clientes. Assine o Essencial ou o Completo pra continuar cadastrando.`;
    return;
  }
  const { error } = await supabaseClient.from('clientes').insert({
    empresa_id: empresaAtual.id,
    nome,
    telefone: document.getElementById('clTelefone').value.trim(),
    email: document.getElementById('clEmail').value.trim(),
    endereco: document.getElementById('clEndereco').value.trim(),
    observacoes: document.getElementById('clObs').value.trim(),
    classificacao: document.getElementById('clClasse').value || null,
    intervalo_retorno_dias: document.getElementById('clIntervalo').value ? parseInt(document.getElementById('clIntervalo').value) : null
  });
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar cliente.'; return; }
  ['clNome','clTelefone','clEmail','clEndereco','clObs'].forEach(id => document.getElementById(id).value = '');
  document.getElementById('clIntervalo').value = '';
  document.getElementById('clClasse').value = '';
  msg.className = 'msg ok'; msg.textContent = 'Cliente salvo!';
  avancarTour('cliente');
  await clCarregarLista();
}

async function clExcluir(id) {
  if (!(await confirmarAcao('Excluir este cliente? Isso também apaga os orçamentos, agendamentos, ordens de serviço e contratos vinculados a ele. Essa ação não pode ser desfeita.'))) return;
  const { data: agendaDoCliente } = await supabaseClient.from('agenda').select('google_event_id').eq('cliente_id', id).not('google_event_id', 'is', null);
  await supabaseClient.from('ordens_servico').delete().eq('cliente_id', id);
  await supabaseClient.from('agenda').delete().eq('cliente_id', id);
  await supabaseClient.from('orcamentos').delete().eq('cliente_id', id);
  await supabaseClient.from('contratos').delete().eq('cliente_id', id);
  const { error } = await supabaseClient.from('clientes').delete().eq('id', id);
  if (error) { mostrarToast('Erro ao excluir cliente.', 'erro'); return; }
  (agendaDoCliente || []).forEach(a => sincronizarGoogleCalendar({ acao: 'excluir', empresaId: empresaAtual.id, googleEventId: a.google_event_id }));
  await clCarregarLista();
}

/* ===================== EQUIPAMENTOS (cadastro do cliente + histórico) ===================== */

const EQ_TIPOS = [
  { id: 'split', label: 'Split Hi-Wall' },
  { id: 'cassete', label: 'Cassete' },
  { id: 'pisoteto', label: 'Piso Teto' },
  { id: 'multi', label: 'Multi-Split (por evap.)' },
  { id: 'vrf', label: 'VRF/VRV' },
  { id: 'janela', label: 'Janela/Portátil' },
  { id: 'outro', label: 'Outro' }
];

function eqTipoLabel(t) {
  const item = EQ_TIPOS.find(x => x.id === t);
  return item ? item.label : (t || '—');
}

const EQ_HIST_TIPOS = [
  { id: 'instalacao', label: 'Instalação' },
  { id: 'manutencao_preventiva', label: 'Manutenção preventiva' },
  { id: 'manutencao_corretiva', label: 'Manutenção corretiva' },
  { id: 'higienizacao', label: 'Higienização' },
  { id: 'reparo', label: 'Reparo/Conserto' },
  { id: 'outro', label: 'Outro' }
];

function eqHistTipoLabel(t) {
  const item = EQ_HIST_TIPOS.find(x => x.id === t);
  return item ? item.label : (t || '—');
}

async function eqSalvarNovo(clienteId) {
  const msg = document.getElementById('eqMsg');
  const { error } = await supabaseClient.from('equipamentos').insert({
    empresa_id: empresaAtual.id,
    cliente_id: clienteId,
    tipo: document.getElementById('eqTipo').value,
    marca: document.getElementById('eqMarca').value.trim(),
    modelo: document.getElementById('eqModelo').value.trim(),
    capacidade_btu: document.getElementById('eqBtu').value.trim(),
    numero_serie: document.getElementById('eqSerie').value.trim(),
    numero_patrimonio: document.getElementById('eqPatrimonio').value.trim(),
    local_instalacao: document.getElementById('eqLocal').value.trim(),
    data_instalacao: document.getElementById('eqDataInstalacao').value || null,
    observacoes: document.getElementById('eqObs').value.trim(),
    ativo: document.getElementById('eqAtivo').checked
  });
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar equipamento.'; return; }
  msg.className = 'msg ok'; msg.textContent = 'Equipamento salvo!';
  await clVerDetalhes(clienteId);
}

async function eqToggleAtivo(equipamentoId, ativoAtual) {
  await supabaseClient.from('equipamentos').update({ ativo: !ativoAtual }).eq('id', equipamentoId);
}

// Exclusão definitiva (cadastro errado, por exemplo). Pra troca ou desinstalação, o botão de inativar
// continua sendo o caminho que preserva o histórico.
async function eqExcluir(equipamentoId) {
  const confirmou = await confirmarAcao(
    'Excluir este equipamento? O histórico de serviços dele também é apagado e ele deixa de aparecer nas ordens de serviço em que foi marcado (as OS não são apagadas). Se foi só uma troca ou desinstalação e você quer guardar o histórico, use "Marcar como inativo". Essa ação não pode ser desfeita.',
    { titulo: 'Excluir equipamento', textoConfirmar: 'Excluir' }
  );
  if (!confirmou) return false;
  // Tenta apagar direto; se o banco recusar por causa de registros ligados (23503), limpa os vínculos e tenta de novo.
  const tentar = () => supabaseClient.from('equipamentos').delete().eq('id', equipamentoId).select('id');
  let r = await tentar();
  if (r.error && r.error.code === '23503') {
    await supabaseClient.from('ordens_servico_equipamentos').delete().eq('equipamento_id', equipamentoId);
    await supabaseClient.from('equipamento_historico').delete().eq('equipamento_id', equipamentoId);
    r = await tentar();
  }
  if (r.error || !r.data || !r.data.length) {
    console.error('Erro ao excluir equipamento:', r.error);
    mostrarToast('Não foi possível excluir o equipamento. Confira se o SQL de exclusão já foi rodado no Supabase.', 'erro');
    return false;
  }
  mostrarToast('Equipamento excluído.', 'sucesso');
  return true;
}

async function eqVerDetalhes(equipamentoId) {
  const conteudo = document.getElementById("conteudo");
  conteudo.innerHTML = '<div class="card"><p class="vazio">Carregando...</p></div>';
  const [{ data: eq, error }, { data: historico }] = await Promise.all([
    supabaseClient.from('equipamentos').select('*').eq('id', equipamentoId).single(),
    supabaseClient.from('equipamento_historico').select('*').eq('equipamento_id', equipamentoId).order('data_servico', { ascending: false })
  ]);
  if (error || !eq) { conteudo.innerHTML = '<div class="card"><p class="msg erro">Não foi possível carregar o equipamento.</p></div>'; return; }
  eqRenderDetalhe(eq, historico || []);
}

function eqRenderDetalhe(eq, historico) {
  const conteudo = document.getElementById("conteudo");
  const historicoHtml = historico.length
    ? historico.map(h => `
        <div class="lista-item">
          <div class="info">
            <div class="titulo-item">${esc(eqHistTipoLabel(h.tipo_servico))} · ${h.data_servico ? new Date(h.data_servico).toLocaleDateString('pt-BR') : '—'}</div>
            ${h.descricao ? `<div class="sub-item">${esc(h.descricao)}</div>` : ''}
            ${h.responsavel_tecnico ? `<div class="sub-item">Responsável: ${esc(h.responsavel_tecnico)}</div>` : ''}
            ${h.proxima_manutencao ? `<div class="sub-item">Próxima manutenção: ${new Date(h.proxima_manutencao).toLocaleDateString('pt-BR')}</div>` : ''}
            ${h.observacoes ? `<div class="sub-item">${esc(h.observacoes)}</div>` : ''}
            ${h.ordem_servico_id ? `<div class="sub-item" style="cursor:pointer; color:var(--azul);" data-abrir-os-hist="${h.ordem_servico_id}">Ver Ordem de Serviço vinculada →</div>` : ''}
          </div>
        </div>`).join('')
    : '<p class="vazio">Nenhum registro de histórico ainda.</p>';

  conteudo.innerHTML = `
    <div class="card" id="eqDadosCard">
      <div style="display:flex; justify-content:space-between; align-items:flex-start;">
        <div style="flex:1;">
          <h3>${esc(eqTipoLabel(eq.tipo))}</h3>
          <div class="sub-item">${esc([eq.marca, eq.modelo].filter(Boolean).join(' ') || '—')}</div>
          <div class="sub-item">${[eq.capacidade_btu ? esc(eq.capacidade_btu) + ' BTU' : null, eq.local_instalacao ? esc(eq.local_instalacao) : null].filter(Boolean).join(' · ') || ''}</div>
          ${eq.numero_serie ? `<div class="sub-item">Série: ${esc(eq.numero_serie)}</div>` : ''}
          ${eq.numero_patrimonio ? `<div class="sub-item">Patrimônio: ${esc(eq.numero_patrimonio)}</div>` : ''}
          ${eq.data_instalacao ? `<div class="sub-item">Instalado em: ${new Date(eq.data_instalacao).toLocaleDateString('pt-BR')}</div>` : ''}
          ${eq.observacoes ? `<div class="sub-item" style="margin-top:6px;">${esc(eq.observacoes)}</div>` : ''}
          <span class="status-tag status-${eq.ativo ? 'concluido' : 'cancelado'}" style="margin-top:8px; display:inline-block;">${eq.ativo ? 'Ativo' : 'Inativo'}</span>
        </div>
        <button class="icon-btn" id="eqEditarBtn" title="Editar equipamento">✎</button>
      </div>
      <div class="action-row">
        <button class="btn btn-secundario" id="eqToggleAtivoBtn">${eq.ativo ? 'Marcar como inativo' : 'Reativar equipamento'}</button>
        <button class="btn btn-perigo" id="eqExcluirBtn">Excluir equipamento</button>
      </div>
    </div>
    <div class="card">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h3>Histórico de serviços</h3>
        <button class="btn btn-secundario" id="eqHistAbrirFormBtn" style="width:auto; padding:6px 14px; font-size:13px; margin:0;">+ Adicionar</button>
      </div>
      <div class="hidden" id="eqHistFormCard" style="margin-top:14px;">
        <label>Data do serviço</label>
        <input type="date" id="eqHistData" value="${new Date().toISOString().slice(0, 10)}">
        <label>Tipo de serviço</label>
        <select id="eqHistTipo">${EQ_HIST_TIPOS.map(t => `<option value="${t.id}">${esc(t.label)}</option>`).join('')}</select>
        <label>Descrição</label><input type="text" id="eqHistDescricao" placeholder="O que foi feito">
        <label>Responsável técnico</label><input type="text" id="eqHistResponsavel" placeholder="Opcional">
        <label>Próxima manutenção</label><input type="date" id="eqHistProxima">
        <label>Observações</label><input type="text" id="eqHistObs" placeholder="Opcional">
        <div class="msg" id="eqHistMsg"></div>
        <div class="action-row">
          <button class="btn" id="eqHistSalvarBtn">Salvar registro</button>
          <button class="btn btn-secundario" id="eqHistCancelarBtn">Cancelar</button>
        </div>
      </div>
      <div style="margin-top:12px;">${historicoHtml}</div>
    </div>
    <div class="voltar-link" id="eqVoltarBtn">← Voltar para o cliente</div>
  `;

  document.getElementById('eqVoltarBtn').addEventListener('click', () => clVerDetalhes(eq.cliente_id));
  document.getElementById('eqEditarBtn').addEventListener('click', () => eqMostrarEdicao(eq));
  document.getElementById('eqToggleAtivoBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, async () => {
    await eqToggleAtivo(eq.id, eq.ativo);
    await eqVerDetalhes(eq.id);
  }, ''));
  document.getElementById('eqExcluirBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, async () => {
    const excluiu = await eqExcluir(eq.id);
    if (excluiu) await clVerDetalhes(eq.cliente_id);
  }, ''));
  document.getElementById('eqHistAbrirFormBtn').addEventListener('click', () => {
    document.getElementById('eqHistFormCard').classList.remove('hidden');
    document.getElementById('eqHistAbrirFormBtn').classList.add('hidden');
  });
  document.getElementById('eqHistCancelarBtn').addEventListener('click', () => eqVerDetalhes(eq.id));
  document.getElementById('eqHistSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, () => eqHistSalvar(eq.id)));
  conteudo.querySelectorAll('[data-abrir-os-hist]').forEach(el => {
    el.addEventListener('click', () => osAbrirComContexto({ osId: el.getAttribute('data-abrir-os-hist') }));
  });
}

function eqMostrarEdicao(eq) {
  const card = document.getElementById('eqDadosCard');
  card.innerHTML = `
    <h3>Editar equipamento</h3>
    <label>Tipo</label>
    <select id="eqEditTipo">${EQ_TIPOS.map(t => `<option value="${t.id}" ${eq.tipo === t.id ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select>
    <div class="grid2">
      <div class="field"><label>Marca</label><input type="text" id="eqEditMarca" value="${esc(eq.marca || '')}"></div>
      <div class="field"><label>Modelo</label><input type="text" id="eqEditModelo" value="${esc(eq.modelo || '')}"></div>
    </div>
    <div class="grid2">
      <div class="field"><label>Capacidade (BTU)</label><input type="text" id="eqEditBtu" value="${esc(eq.capacidade_btu || '')}"></div>
      <div class="field"><label>Local de instalação</label><input type="text" id="eqEditLocal" value="${esc(eq.local_instalacao || '')}"></div>
    </div>
    <div class="grid2">
      <div class="field"><label>Número de série</label><input type="text" id="eqEditSerie" value="${esc(eq.numero_serie || '')}"></div>
      <div class="field"><label>Número de patrimônio</label><input type="text" id="eqEditPatrimonio" value="${esc(eq.numero_patrimonio || '')}"></div>
    </div>
    <label>Data de instalação</label><input type="date" id="eqEditDataInstalacao" value="${eq.data_instalacao || ''}">
    <label>Observações</label><input type="text" id="eqEditObs" value="${esc(eq.observacoes || '')}">
    <div class="checkbox-row"><input type="checkbox" id="eqEditAtivo" ${eq.ativo ? 'checked' : ''}><label>Equipamento ativo</label></div>
    <div class="msg" id="eqEditMsg"></div>
    <div class="action-row">
      <button class="btn" id="eqEditSalvarBtn">Salvar</button>
      <button class="btn btn-secundario" id="eqEditCancelarBtn">Cancelar</button>
    </div>
  `;
  document.getElementById('eqEditSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, () => eqSalvarEdicao(eq.id)));
  document.getElementById('eqEditCancelarBtn').addEventListener('click', () => eqVerDetalhes(eq.id));
}

async function eqSalvarEdicao(id) {
  const msg = document.getElementById('eqEditMsg');
  const { error } = await supabaseClient.from('equipamentos').update({
    tipo: document.getElementById('eqEditTipo').value,
    marca: document.getElementById('eqEditMarca').value.trim(),
    modelo: document.getElementById('eqEditModelo').value.trim(),
    capacidade_btu: document.getElementById('eqEditBtu').value.trim(),
    numero_serie: document.getElementById('eqEditSerie').value.trim(),
    numero_patrimonio: document.getElementById('eqEditPatrimonio').value.trim(),
    local_instalacao: document.getElementById('eqEditLocal').value.trim(),
    data_instalacao: document.getElementById('eqEditDataInstalacao').value || null,
    observacoes: document.getElementById('eqEditObs').value.trim(),
    ativo: document.getElementById('eqEditAtivo').checked,
    updated_at: new Date().toISOString()
  }).eq('id', id);
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar.'; return; }
  await eqVerDetalhes(id);
}

// Nesta etapa a Ordem de Serviço do histórico é sempre nula (vínculo manual/automático com OS
// fica para uma etapa posterior). O parâmetro já existe pronto pra receber um ordemServicoId no futuro.
async function eqHistSalvar(equipamentoId, ordemServicoId) {
  const msg = document.getElementById('eqHistMsg');
  const dataServico = document.getElementById('eqHistData').value;
  if (!dataServico) { msg.className = 'msg erro'; msg.textContent = 'Informe a data do serviço.'; marcarCampoInvalido(document.getElementById('eqHistData')); return; }
  const { data: eq } = await supabaseClient.from('equipamentos').select('empresa_id').eq('id', equipamentoId).single();
  const { error } = await supabaseClient.from('equipamento_historico').insert({
    empresa_id: eq ? eq.empresa_id : empresaAtual.id,
    equipamento_id: equipamentoId,
    ordem_servico_id: ordemServicoId || null,
    data_servico: dataServico,
    tipo_servico: document.getElementById('eqHistTipo').value,
    descricao: document.getElementById('eqHistDescricao').value.trim(),
    responsavel_tecnico: document.getElementById('eqHistResponsavel').value.trim(),
    proxima_manutencao: document.getElementById('eqHistProxima').value || null,
    observacoes: document.getElementById('eqHistObs').value.trim()
  });
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar registro.'; return; }
  await eqVerDetalhes(equipamentoId);
}

// Sincroniza quais equipamentos uma OS atende (tabela de ligação ordens_servico_equipamentos)
// a partir da seleção atual de checkboxes na tela. Só mexe na ligação — nunca apaga um
// registro de equipamento_historico já criado, mesmo que o equipamento seja desmarcado depois.
async function eqOsSincronizarSelecao(osId, selecionados) {
  const { data: atuais } = await supabaseClient.from('ordens_servico_equipamentos').select('id,equipamento_id').eq('ordem_servico_id', osId);
  const atuaisArr = atuais || [];
  const idsAtuais = atuaisArr.map(a => a.equipamento_id);
  const paraInserir = selecionados.filter(id => !idsAtuais.includes(id));
  const paraRemover = atuaisArr.filter(a => !selecionados.includes(a.equipamento_id)).map(a => a.id);
  if (paraInserir.length) {
    await supabaseClient.from('ordens_servico_equipamentos').insert(
      paraInserir.map(equipamentoId => ({ empresa_id: empresaAtual.id, ordem_servico_id: osId, equipamento_id: equipamentoId }))
    );
  }
  if (paraRemover.length) {
    await supabaseClient.from('ordens_servico_equipamentos').delete().in('id', paraRemover);
  }
}

/* ===================== AGENDA (CALENDÁRIO + OS) ===================== */

let agModo = 'calendario';
let agCalendarRef = null;
let agDiaSelecionado = null;
let agAgendaSelecionadaId = null;
let agAgendaAtualObj = null;
let osContexto = null;

async function renderAgenda() {
  agModo = 'calendario';
  if (!agCalendarRef) agCalendarRef = new Date();
  await agReconciliarComOS();
  const conteudo = document.getElementById("conteudo");
  const { data: clientes } = await supabaseClient.from("clientes").select("id,nome").eq("empresa_id", empresaAtual.id).order("nome");
  const opcoesClientes = (clientes || []).map(c => `<option value="${c.id}">${esc(c.nome)}</option>`).join('');

  conteudo.innerHTML = `
    <div class="atalhos-row">
      <button class="atalho-btn atalho-primario" id="agAbrirNovaOSBtn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE_OS}</svg>
        <span>Nova OS</span>
      </button>
      <button class="atalho-btn atalho-secundario" id="agAbrirFormBtn">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
        <span>Novo compromisso</span>
      </button>
    </div>
    <div class="card hidden" id="agFormCard">
      <h3>Novo compromisso</h3>
      <p class="note" style="margin-top:-6px;">Pra reuniões, visitas técnicas ou qualquer coisa que não seja uma Ordem de Serviço. Se for um serviço, use "Nova OS" em vez disso.</p>
      <label>Título</label><input type="text" id="agTitulo" placeholder="Ex: Reunião com fornecedor, visita técnica...">
      <label>Tipo</label>
      <select id="agTipo">
        <option value="visita">Visita técnica</option>
        <option value="reuniao">Reunião</option>
        <option value="outro">Outro</option>
      </select>
      <label>Cliente (opcional)</label>
      <select id="agCliente"><option value="">— nenhum —</option>${opcoesClientes}</select>
      <label>Data e hora</label><input type="datetime-local" id="agDataHora">
      <label>Observações</label><input type="text" id="agObs" placeholder="Opcional">
      <div class="msg" id="agMsg"></div>
      <button class="btn" id="agSalvarBtn">Adicionar à agenda</button>
    </div>
    <button class="btn btn-secundario" id="agVerKanbanBtn">📋 Ver ordens de serviço por status</button>
    <div class="card" id="agDinamicoCard"><p class="vazio">Carregando...</p></div>
  `;
  document.getElementById("agAbrirNovaOSBtn").addEventListener("click", irParaNovaOS);
  document.getElementById("agAbrirFormBtn").addEventListener("click", () => {
    document.getElementById("agFormCard").classList.remove("hidden");
    document.getElementById("agTitulo").focus();
  });
  document.getElementById("agSalvarBtn").addEventListener("click", (e) => comCarregamento(e.currentTarget, agSalvarNovo));
  document.getElementById("agVerKanbanBtn").addEventListener("click", () => { agModo = 'kanban'; agAtualizarDinamico(); });
  await agAtualizarDinamico();
}

async function agSalvarNovo() {
  const titulo = document.getElementById('agTitulo').value.trim();
  const dataHora = document.getElementById('agDataHora').value;
  const msg = document.getElementById('agMsg');
  if (!titulo || !dataHora) {
    msg.className = 'msg erro'; msg.textContent = 'Preencha título e data/hora.';
    if (!titulo) marcarCampoInvalido(document.getElementById('agTitulo'));
    else marcarCampoInvalido(document.getElementById('agDataHora'));
    return;
  }
  const clienteId = document.getElementById('agCliente').value || null;
  const { data: novoAg, error } = await supabaseClient.from('agenda').insert({
    empresa_id: empresaAtual.id,
    cliente_id: clienteId,
    titulo,
    tipo: document.getElementById('agTipo').value,
    data_hora: new Date(dataHora).toISOString(),
    observacoes: document.getElementById('agObs').value.trim()
  }).select().single();
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar.'; return; }
  sincronizarGoogleCalendar({ acao: 'criar', agendaId: novoAg.id });
  const dataObj = new Date(dataHora);
  ['agTitulo', 'agDataHora', 'agObs'].forEach(id => document.getElementById(id).value = '');
  msg.className = 'msg ok'; msg.textContent = 'Adicionado!';
  agModo = 'calendario';
  agCalendarRef = new Date(dataObj.getFullYear(), dataObj.getMonth(), 1);
  await agAtualizarDinamico();
}

function sincronizarGoogleCalendar(payload) {
  // Melhor esforço: nunca trava a ação principal se o Google falhar ou não estiver conectado
  supabaseClient.functions.invoke('sync-google-calendar', { body: payload }).catch(e => console.warn('Sync Google Agenda falhou:', e));
}

function agTipoLabel(t) {
  return { visita: 'Visita técnica', reuniao: 'Reunião', instalacao: 'Instalação', manutencao: 'Manutenção', outro: 'Outro' }[t] || t;
}

function agFormatarData(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' }) + ' às ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

async function agAtualizarStatus(id, status) {
  await supabaseClient.from('agenda').update({ status }).eq('id', id);
  await agAtualizarDinamico();
}

async function agAtualizarDinamico() {
  const card = document.getElementById('agDinamicoCard');
  card.innerHTML = '<p class="vazio">Carregando...</p>';
  if (agModo === 'calendario') await agRenderCalendario(card);
  else if (agModo === 'dia') await agRenderDia(card);
  else if (agModo === 'compromisso') await agRenderCompromisso(card);
  else if (agModo === 'os') await agRenderOS(card);
  else if (agModo === 'kanban') await agRenderKanban(card);
  else if (agModo === 'novaOS') await agRenderNovaOS(card);
}

async function irParaKanbanOS() {
  ativarTab('agenda');
  await renderAgenda();
  agModo = 'kanban';
  await agAtualizarDinamico();
}

async function agRenderKanban(card) {
  const { data, error } = await supabaseClient
    .from('ordens_servico')
    .select('id, descricao, valor, status, pago, created_at, clientes(nome)')
    .eq('empresa_id', empresaAtual.id)
    .order('created_at', { ascending: false });

  if (error) { card.innerHTML = '<button class="btn btn-secundario" id="kbVoltarBtn">← Voltar ao calendário</button><p class="msg erro">Erro ao carregar ordens de serviço.</p>'; document.getElementById('kbVoltarBtn').addEventListener('click', () => { agModo = 'calendario'; agAtualizarDinamico(); }); return; }

  const os = data || [];
  const html = osKanbanSecaoHtml('Aberta', 'agendado', os.filter(o => o.status === 'aberta'))
    + osKanbanSecaoHtml('Em andamento', 'agendado', os.filter(o => o.status === 'em_andamento'))
    + osKanbanSecaoHtml('Concluída', 'concluido', os.filter(o => o.status === 'concluida'));

  card.innerHTML = `
    <button class="btn btn-secundario" id="kbVoltarBtn" style="margin-top:0; margin-bottom:16px;">← Voltar ao calendário</button>
    <h3 style="font-size:16px;">Ordens de serviço por status</h3>
    ${html}
  `;
  document.getElementById('kbVoltarBtn').addEventListener('click', () => { agModo = 'calendario'; agAtualizarDinamico(); });
  ligarCliquesKanban(card);
}

function agParaInputDatetime(iso) {
  const d = new Date(iso);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function agRenderCompromisso(card) {
  const { data: ag } = await supabaseClient.from('agenda').select('*, clientes(nome)').eq('id', agAgendaSelecionadaId).single();
  agAgendaAtualObj = ag;

  const { data: osVinculada } = await supabaseClient.from('ordens_servico').select('id,valor,status,dados').eq('agenda_id', agAgendaSelecionadaId).maybeSingle();
  const itensOS = osVinculada ? osExtrairItensParaExibir(osVinculada.dados) : [];
  const resumoServico = itensOS.length ? itensOS.map(i => i.titulo).join(', ') : agTipoLabel(ag.tipo);

  card.innerHTML = `
    <div class="voltar-link" id="cpVoltarBtn" style="margin-top:0;margin-bottom:10px;text-align:left;">← Voltar</div>
    <h3 style="font-size:15px;">${ag.clientes ? esc(ag.clientes.nome) : 'Sem cliente vinculado'}</h3>
    ${ag.cliente_id ? `<div class="voltar-link" id="cpVerClienteBtn" style="margin-top:0; margin-bottom:12px; text-align:left;">Ver ficha completa do cliente →</div>` : ''}
    <div class="card" style="margin-bottom:16px;">
      <div style="font-size:12px; color:var(--cinza-texto); font-weight:600; text-transform:uppercase; margin-bottom:4px;">Serviço</div>
      <div style="font-weight:700; font-size:14.5px;">${esc(resumoServico)}</div>
      ${osVinculada ? `<div class="sub-item" style="margin-top:4px;">${money(osVinculada.valor || 0)}</div>` : ''}
    </div>
    <label>Título</label><input type="text" id="cpTitulo" value="${esc(ag.titulo || '')}">
    <label>Data e hora</label><input type="datetime-local" id="cpDataHora" value="${agParaInputDatetime(ag.data_hora)}">
    <label>Status</label>
    <select id="cpStatus" ${osVinculada && ag.status !== 'cancelado' ? 'disabled' : ''}>
      <option value="agendado" ${ag.status === 'agendado' ? 'selected' : ''}>Agendado</option>
      <option value="concluido" ${ag.status === 'concluido' ? 'selected' : ''}>Concluído</option>
      <option value="cancelado" ${ag.status === 'cancelado' ? 'selected' : ''}>Cancelado</option>
    </select>
    ${osVinculada && ag.status !== 'cancelado' ? '<p class="note" style="margin-top:-6px;">Este agendamento pertence a uma Ordem de Serviço — o status acompanha a OS automaticamente.</p>' : ''}
    <label>Observações</label><input type="text" id="cpObs" value="${esc(ag.observacoes || '')}">
    <div class="msg" id="cpMsg"></div>
    <button class="btn" id="cpSalvarBtn">Salvar alterações</button>
    <button class="btn btn-secundario" id="cpIcsBtn">📅 Adicionar ao calendário do celular</button>
    ${osVinculada ? `<button class="btn btn-secundario" id="cpAbrirOSBtn">Ver Ordem de Serviço</button>` : ''}
    <button class="btn btn-secundario" id="cpExcluirBtn" style="color:var(--erro); border-color:var(--erro);">Excluir este compromisso</button>
  `;
  document.getElementById('cpVoltarBtn').addEventListener('click', () => { agModo = 'dia'; agAtualizarDinamico(); });
  document.getElementById('cpSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, cpSalvar));
  document.getElementById('cpIcsBtn').addEventListener('click', () => agBaixarIcs(Object.assign({}, ag, {
    titulo: document.getElementById('cpTitulo').value.trim() || ag.titulo,
    data_hora: document.getElementById('cpDataHora').value ? new Date(document.getElementById('cpDataHora').value).toISOString() : ag.data_hora
  })));
  document.getElementById('cpAbrirOSBtn')?.addEventListener('click', () => osAbrirComContexto({ osId: osVinculada.id }));
  document.getElementById('cpExcluirBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, cpExcluir, 'Excluindo...'));
  if (ag.cliente_id) document.getElementById('cpVerClienteBtn').addEventListener('click', () => irParaFichaCliente(ag.cliente_id));
}

async function cpSalvar() {
  const msg = document.getElementById('cpMsg');
  const dataHora = document.getElementById('cpDataHora').value;
  if (!dataHora) { msg.className = 'msg erro'; msg.textContent = 'Escolha data e hora.'; return; }
  const { error } = await supabaseClient.from('agenda').update({
    titulo: document.getElementById('cpTitulo').value.trim(),
    data_hora: new Date(dataHora).toISOString(),
    ...(document.getElementById('cpStatus').disabled ? {} : { status: document.getElementById('cpStatus').value }),
    observacoes: document.getElementById('cpObs').value.trim()
  }).eq('id', agAgendaSelecionadaId);
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar.'; return; }
  sincronizarGoogleCalendar({ acao: 'atualizar', agendaId: agAgendaSelecionadaId });
  msg.className = 'msg ok'; msg.textContent = 'Salvo!';
}

async function cpExcluir() {
  if (!(await confirmarAcao('Excluir este compromisso? Se houver uma Ordem de Serviço vinculada, ela deixará de estar associada a um agendamento, mas não será apagada. Essa ação não pode ser desfeita.'))) return;
  const msg = document.getElementById('cpMsg');
  const { data: agAntiga } = await supabaseClient.from('agenda').select('google_event_id').eq('id', agAgendaSelecionadaId).maybeSingle();
  await supabaseClient.from('ordens_servico').update({ agenda_id: null }).eq('agenda_id', agAgendaSelecionadaId);
  const { error } = await supabaseClient.from('agenda').delete().eq('id', agAgendaSelecionadaId);
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao excluir.'; return; }
  if (agAntiga && agAntiga.google_event_id) {
    sincronizarGoogleCalendar({ acao: 'excluir', empresaId: empresaAtual.id, googleEventId: agAntiga.google_event_id });
  }
  agModo = 'dia';
  agAtualizarDinamico();
}

async function agRenderCalendario(card) {
  const ref = agCalendarRef;
  const ano = ref.getFullYear(), mes = ref.getMonth();
  const primeiroDia = new Date(ano, mes, 1);
  const ultimoDia = new Date(ano, mes + 1, 0);
  const inicioRange = new Date(ano, mes, 1, 0, 0, 0).toISOString();
  const fimRange = new Date(ano, mes, ultimoDia.getDate(), 23, 59, 59).toISOString();

  const { data } = await supabaseClient
    .from('agenda')
    .select('id, data_hora')
    .eq('empresa_id', empresaAtual.id)
    .neq('status', 'cancelado')
    .gte('data_hora', inicioRange)
    .lte('data_hora', fimRange);

  // Descobre quais compromissos pertencem a uma OS (os demais são reuniões/visitas avulsas)
  const idsMes = (data || []).map(a => a.id);
  let idsDeOS = new Set();
  if (idsMes.length) {
    const { data: osMes } = await supabaseClient.from('ordens_servico').select('agenda_id').in('agenda_id', idsMes);
    idsDeOS = new Set((osMes || []).map(o => o.agenda_id));
  }
  const porDia = {};
  (data || []).forEach(a => {
    const dia = new Date(a.data_hora).getDate();
    if (!porDia[dia]) porDia[dia] = { os: false, comp: false };
    if (idsDeOS.has(a.id)) porDia[dia].os = true; else porDia[dia].comp = true;
  });

  const nomeMes = ref.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  const primeiroDiaSemana = primeiroDia.getDay();
  const totalDias = ultimoDia.getDate();
  const diasSemana = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];
  const hoje = new Date();

  let celulas = '';
  for (let i = 0; i < primeiroDiaSemana; i++) celulas += `<div></div>`;
  for (let d = 1; d <= totalDias; d++) {
    const tem = porDia[d];
    const ehHoje = hoje.getFullYear() === ano && hoje.getMonth() === mes && hoje.getDate() === d;
    celulas += `<div class="cal-dia ${tem ? 'cal-tem' : ''} ${ehHoje ? 'cal-hoje' : ''}" data-dia="${d}">${d}${tem ? `<span class="cal-dots">${tem.os ? '<span class="cal-dot cal-dot-os"></span>' : ''}${tem.comp ? '<span class="cal-dot cal-dot-comp"></span>' : ''}</span>` : ''}</div>`;
  }

  card.innerHTML = `
    <div class="cal-topo">
      <button class="icon-btn" id="calAnteriorBtn">‹</button>
      <span style="font-weight:700; text-transform:capitalize;">${nomeMes}</span>
      <button class="icon-btn" id="calProximoBtn">›</button>
    </div>
    <div class="cal-grid cal-cabecalho">${diasSemana.map(d => `<div>${d}</div>`).join('')}</div>
    <div class="cal-grid">${celulas}</div>
    <div class="cal-legenda"><span><i class="cal-dot cal-dot-os"></i> Ordem de Serviço</span><span><i class="cal-dot cal-dot-comp"></i> Compromisso (reunião, visita)</span></div>
  `;

  document.getElementById('calAnteriorBtn').addEventListener('click', () => { agCalendarRef = new Date(ano, mes - 1, 1); agAtualizarDinamico(); });
  document.getElementById('calProximoBtn').addEventListener('click', () => { agCalendarRef = new Date(ano, mes + 1, 1); agAtualizarDinamico(); });
  card.querySelectorAll('[data-dia]').forEach(el => {
    el.addEventListener('click', () => {
      const dia = parseInt(el.getAttribute('data-dia'));
      agDiaSelecionado = new Date(ano, mes, dia);
      agModo = 'dia';
      agAtualizarDinamico();
    });
  });
}

async function agRenderDia(card) {
  const dia = agDiaSelecionado;
  const inicio = new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), 0, 0, 0).toISOString();
  const fim = new Date(dia.getFullYear(), dia.getMonth(), dia.getDate(), 23, 59, 59).toISOString();
  const { data } = await supabaseClient
    .from('agenda')
    .select('*, clientes(nome)')
    .eq('empresa_id', empresaAtual.id)
    .neq('status', 'cancelado')
    .gte('data_hora', inicio).lte('data_hora', fim)
    .order('data_hora');

  let idsDeOSDia = new Set();
  if (data && data.length) {
    const { data: osDia } = await supabaseClient.from('ordens_servico').select('agenda_id').in('agenda_id', data.map(a => a.id));
    idsDeOSDia = new Set((osDia || []).map(o => o.agenda_id));
  }
  const lista = (data && data.length) ? data.map(a => `
    <div class="lista-item" style="cursor:pointer;" data-agenda="${a.id}">
      <div class="info">
        <div class="titulo-item"><i class="cal-dot ${idsDeOSDia.has(a.id) ? 'cal-dot-os' : 'cal-dot-comp'}" style="display:inline-block; margin:0 6px 1px 0;"></i>${esc(a.clientes ? a.clientes.nome : (a.titulo || 'Sem cliente'))}</div>
        <div class="sub-item">${new Date(a.data_hora).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} · ${idsDeOSDia.has(a.id) ? 'Ordem de Serviço' : agTipoLabel(a.tipo)}</div>
        <span class="status-tag status-${a.status}">${a.status}</span>
      </div>
    </div>
  `).join('') : '<p class="vazio">Nenhum compromisso neste dia.</p>';

  card.innerHTML = `
    <div class="voltar-link" id="diaVoltarBtn" style="margin-top:0; margin-bottom:10px; text-align:left;">← Voltar ao calendário</div>
    <h3 style="font-size:15px; text-transform:capitalize;">${dia.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit' })}</h3>
    ${lista}
  `;
  document.getElementById('diaVoltarBtn').addEventListener('click', () => { agModo = 'calendario'; agAtualizarDinamico(); });
  card.querySelectorAll('[data-agenda]').forEach(el => {
    el.addEventListener('click', () => { agAgendaSelecionadaId = el.getAttribute('data-agenda'); agModo = 'compromisso'; agAtualizarDinamico(); });
  });
}

function osExtrairItensParaExibir(dados) {
  if (!dados) return [];
  if (Array.isArray(dados.items)) {
    return dados.items.map(it => {
      if (it.titulo !== undefined) return it; // já vem pronto (formato novo)
      const d = avItemDescricaoCliente(it);
      const cfg = construirConfigEstruturado(empresaAtual.precos.config);
      const r = avCalcItem(it, cfg);
      return { titulo: d.titulo, detalhe: d.detalhe, valor: r.total };
    });
  }
  if (dados.tipo) {
    const d = avItemDescricaoCliente(dados);
    return [{ titulo: d.titulo, detalhe: d.detalhe, valor: null }];
  }
  return [];
}

function ctItemDescricao(e) {
  const ehMultiplo = (e.tipo === 'multi' || e.tipo === 'vrf');
  const porteTxt = ehMultiplo ? (e.evaps || []).map(ev => `${ev.qtd}x ${ev.porte}`).join(', ') : e.porte;
  const qtdTxt = ehMultiplo ? (e.evaps || []).reduce((s, ev) => s + (parseInt(ev.qtd) || 1), 0) : e.qtd;
  return { titulo: CT_TIPOS.find(t => t.id === e.tipo).label, detalhe: `${porteTxt} · ${qtdTxt}x · acesso ${CT_ACESSOS.find(a => a.id === e.acesso).label.toLowerCase()}` };
}

async function agRenderOS(card) {
  let clienteInfo = null, clienteId = null, origemLabel = '', origemValor = null, itensPreview = [], osExistente = null, orcDesconto = null;

  if (osContexto.osId) {
    const { data: osDireta } = await supabaseClient.from('ordens_servico').select('*').eq('id', osContexto.osId).maybeSingle();
    if (osDireta) {
      osExistente = osDireta;
      osContexto.agendaId = osDireta.agenda_id || null;
      osContexto.orcamentoId = osDireta.orcamento_id || null;
      osContexto.contratoId = osDireta.contrato_id || null;
      osContexto.clienteId = osDireta.cliente_id || osContexto.clienteId;
    }
  }

  if (osContexto.orcamentoId) {
    const { data: orc } = await supabaseClient.from('orcamentos').select('*, clientes(nome,telefone,endereco,cpf_cnpj)').eq('id', osContexto.orcamentoId).maybeSingle();
    if (orc) {
      clienteInfo = orc.clientes; clienteId = orc.cliente_id;
      origemLabel = esc((orc.dados && orc.dados.numero) || 'Orçamento avulso');
      origemValor = orc.valor_total;
      // Desconto à vista salvo no orçamento (dados.desconto): reaproveita pra mostrar
      // na OS o valor cheio, o desconto e o valor à vista a cobrar.
      if (orc.dados && orc.dados.desconto && orc.valor_total > 0) {
        const dv = parseFloat(orc.dados.desconto.valor) || 0;
        let dValor = 0, dPct = 0;
        if (orc.dados.desconto.tipo === 'percentual') { dPct = dv; dValor = orc.valor_total * (dv / 100); }
        else { dValor = dv; dPct = orc.valor_total > 0 ? (dv / orc.valor_total) * 100 : 0; }
        if (dValor > orc.valor_total) dValor = orc.valor_total;
        if (dValor > 0) orcDesconto = { valor: dValor, percentual: Math.round(dPct * 100) / 100, totalComDesconto: orc.valor_total - dValor };
      }
      const cfg = construirConfigEstruturado(empresaAtual.precos.config);
      itensPreview = ((orc.dados && orc.dados.items) || []).map(it => {
        const d = avItemDescricaoCliente(it);
        const r = avCalcItem(it, cfg);
        return { titulo: d.titulo, detalhe: d.detalhe, valor: r.total };
      });
      // Reaproveita o(s) tipo(s) de serviço já cadastrados no orçamento (instalação/manutenção/higienização)
      // em vez de criar um vocabulário novo. Se os itens forem de tipos diferentes, cai em "outro".
      const tiposBrutos = ((orc.dados && orc.dados.items) || []).map(it => it.tipo).filter(Boolean);
      const tipoUnico = tiposBrutos.length && tiposBrutos.every(t => t === tiposBrutos[0]) ? tiposBrutos[0] : null;
      osContexto._tipoServicoOrigem = { instalacao: 'instalacao', manutencao: 'manutencao_corretiva', higienizacao: 'higienizacao' }[tipoUnico] || 'outro';
      // Instalação pura (só itens de instalação) já cria o equipamento sozinha ao concluir —
      // não faz sentido mostrar seleção manual de equipamento nesse caso.
      osContexto._instalacaoPura = tiposBrutos.length > 0 && tiposBrutos.every(t => t === 'instalacao');
      if (!osExistente) { const { data: os } = await supabaseClient.from('ordens_servico').select('*').eq('orcamento_id', osContexto.orcamentoId).maybeSingle(); osExistente = os; }
    }
  } else if (osContexto.contratoId) {
    const { data: ctr } = await supabaseClient.from('contratos').select('*, clientes(nome,telefone,endereco,cpf_cnpj)').eq('id', osContexto.contratoId).maybeSingle();
    if (ctr) {
      clienteInfo = ctr.clientes; clienteId = ctr.cliente_id;
      origemLabel = 'Contrato de manutenção';
      origemValor = ctr.valor_visita;
      osContexto._tipoServicoOrigem = 'manutencao_preventiva'; // PMOC é manutenção programada
      osContexto._instalacaoPura = false; // contrato de manutenção nunca é instalação
      const cfgP = Object.assign({}, CT_VALORES_PADRAO, (empresaAtual.precos.pmoc || {}));
      itensPreview = ((ctr.dados && ctr.dados.equipamentos) || []).map(e => {
        const d = ctItemDescricao(e);
        return { titulo: d.titulo, detalhe: d.detalhe, valor: ctCalcularItem(e, cfgP) };
      });
      if (!osExistente) { const { data: os } = await supabaseClient.from('ordens_servico').select('*').eq('contrato_id', osContexto.contratoId).maybeSingle(); osExistente = os; }
    }
  }

  if (!clienteId && osContexto.clienteId) clienteId = osContexto.clienteId;
  if (!clienteInfo && clienteId) {
    const { data: cli } = await supabaseClient.from('clientes').select('nome,telefone,endereco,cpf_cnpj').eq('id', clienteId).maybeSingle();
    clienteInfo = cli;
  }
  osContexto.clienteId = clienteId;
  osContexto.clienteNome = clienteInfo ? clienteInfo.nome : null;

  let equipamentosOsHtml = '';
  if (osExistente && clienteId && osContexto._instalacaoPura) {
    // Instalação pura: nada pra selecionar aqui — o equipamento novo é criado sozinho ao concluir.
    equipamentosOsHtml = `
      <div class="card">
        <h3 style="font-size:15px;">Equipamentos</h3>
        <p class="note" style="margin-top:-4px;">Este serviço é de instalação — o equipamento novo é cadastrado automaticamente no cliente quando a OS for concluída.</p>
      </div>`;
  } else if (osExistente && clienteId) {
    const [{ data: equipAtivos }, { data: vinculadosRows }] = await Promise.all([
      supabaseClient.from('equipamentos').select('*').eq('cliente_id', clienteId).eq('ativo', true).order('created_at'),
      supabaseClient.from('ordens_servico_equipamentos').select('equipamento_id').eq('ordem_servico_id', osExistente.id)
    ]);
    const idsVinculados = (vinculadosRows || []).map(v => v.equipamento_id);
    let listaEquip = equipAtivos || [];
    const idsJaListados = new Set(listaEquip.map(e => e.id));
    // Um equipamento já vinculado que foi inativado depois continua aparecendo (marcado),
    // pra não sumir da tela e "desvincular" sozinho sem o usuário pedir.
    const idsInativosVinculados = idsVinculados.filter(vid => !idsJaListados.has(vid));
    if (idsInativosVinculados.length) {
      const { data: extras } = await supabaseClient.from('equipamentos').select('*').in('id', idsInativosVinculados);
      listaEquip = listaEquip.concat(extras || []);
    }
    const itensCheckbox = listaEquip.length
      ? listaEquip.map(eq => `
          <div class="checkbox-row">
            <input type="checkbox" id="osEquip_${eq.id}" data-eq-check="${eq.id}" ${idsVinculados.includes(eq.id) ? 'checked' : ''}>
            <label for="osEquip_${eq.id}">${esc(eqTipoLabel(eq.tipo))}${eq.marca ? ' · ' + esc(eq.marca) : ''}${eq.modelo ? ' ' + esc(eq.modelo) : ''}${eq.capacidade_btu ? ' · ' + esc(eq.capacidade_btu) + ' BTU' : ''}${eq.local_instalacao ? ' · ' + esc(eq.local_instalacao) : ''}${!eq.ativo ? ' (inativo)' : ''}</label>
          </div>`).join('')
      : '<p class="vazio">Este cliente ainda não tem equipamento cadastrado.</p>';
    equipamentosOsHtml = `
      <div class="card">
        <h3 style="font-size:15px;">Equipamentos atendidos</h3>
        <p class="note" style="margin-top:-4px;">Marque os equipamentos que receberam serviço nesta OS. Quando a OS estiver Concluída, cada um marcado ganha um registro no histórico dele.</p>
        ${itensCheckbox}
      </div>`;
  }

  const itensExibir = osExistente ? osExtrairItensParaExibir(osExistente.dados) : itensPreview;
  osContexto._itensSnapshot = itensExibir;
  const valorSomado = itensExibir.reduce((s, i) => s + (i.valor || 0), 0);
  const valorOrigem = origemValor != null ? origemValor : valorSomado;

  const cabecalho = `
    <div class="voltar-link" id="osVoltarBtn" style="margin-top:0;margin-bottom:10px;text-align:left;">← Voltar</div>
    <h3 style="font-size:15px;">${esc(clienteInfo ? clienteInfo.nome : 'Cliente')}</h3>
    ${origemLabel ? `<div class="sub-item">${origemLabel}</div>` : ''}
    ${clienteInfo && clienteInfo.telefone ? `<div class="sub-item">${esc(clienteInfo.telefone)}</div>` : ''}
    ${clienteInfo && clienteInfo.endereco ? `<div class="sub-item">${esc(clienteInfo.endereco)}</div>` : ''}
    ${clienteId ? `<div class="voltar-link" id="osVerClienteBtn" style="margin-top:6px; margin-bottom:0; text-align:left;">Ver ficha completa do cliente →</div>` : ''}
  `;

  const itensHtml = itensExibir.length
    ? itensExibir.map(it => `
        <div style="padding:10px 0; border-bottom:1px solid var(--cinza-linha);">
          <div style="font-weight:700; font-size:13.5px;">${esc(it.titulo)}</div>
          <div class="sub-item">${esc(it.detalhe)}</div>
          ${it.valor != null ? `<div style="text-align:right; color:var(--azul); font-weight:700; font-size:13px; margin-top:4px;">${money(it.valor)}</div>` : ''}
        </div>`).join('')
    : '<p class="vazio">Sem detalhes salvos deste serviço.</p>';

  const valorInicial = osExistente ? osExistente.valor : (orcDesconto ? orcDesconto.totalComDesconto : valorOrigem);
  const formasPagamento = [
    ['dinheiro', 'Dinheiro'], ['pix', 'PIX'], ['debito', 'Cartão de débito'], ['credito', 'Cartão de crédito'],
    ['transferencia', 'Transferência'], ['boleto', 'Boleto'], ['combinar', 'A combinar']
  ];
  const formaAtual = (osExistente && osExistente.forma_pagamento) || 'pix';

  card.innerHTML = cabecalho + `
    <div class="card">
      <h3 style="font-size:15px;">Serviço</h3>
      ${itensHtml}
      <div class="item-subtotal" style="margin-top:8px; padding-top:10px;"><span>Total orçado</span><b>${money(valorOrigem)}</b></div>
      ${orcDesconto ? `
      <div class="item-subtotal"><span>Desconto à vista (${String(orcDesconto.percentual).replace('.', ',')}%)</span><b>− ${money(orcDesconto.valor)}</b></div>
      <div class="item-subtotal"><span>À vista (a cobrar)</span><b>${money(orcDesconto.totalComDesconto)}</b></div>` : ''}
    </div>
    ${equipamentosOsHtml}
    ${osExistente && !modoFuncionario ? osCustosCardHtml() : ''}
    <div class="card">
      ${osExistente ? `<label>Status</label>
      <select id="osStatus">
        <option value="aberta" ${osExistente.status === 'aberta' ? 'selected' : ''}>Aberta</option>
        <option value="em_andamento" ${osExistente.status === 'em_andamento' ? 'selected' : ''}>Em andamento</option>
        <option value="concluida" ${osExistente.status === 'concluida' ? 'selected' : ''}>Concluída</option>
      </select>` : ''}
      <label>Valor final da OS (R$)</label>
      <input type="number" id="osValor" value="${valorInicial}">
      <div class="note">${orcDesconto && !osExistente ? 'Já preenchido com o valor à vista (com desconto). Ajuste se o combinado com o cliente for outro valor.' : 'Ajuste aqui se o valor combinado com o cliente ficou diferente do orçado.'}</div>
      ${!osExistente ? `
      <label>Data e hora do serviço</label>
      <input type="datetime-local" id="osDataHoraCriacao">
      <div class="note">Isso já cria o compromisso na agenda junto. Se ainda não souber quando será, pode deixar em branco e agendar depois.</div>` : ''}
      <label>Observações internas</label>
      <input type="text" id="osObs" value="${esc(osExistente ? (osExistente.observacoes || '') : '')}" placeholder="Opcional">
      <div class="checkbox-row"><input type="checkbox" id="osPago" ${osExistente && osExistente.pago ? 'checked' : ''}><label>Serviço pago</label></div>
      <div id="osFormaPagamentoWrap" class="${osExistente && osExistente.pago ? '' : 'hidden'}">
        <label>Forma de pagamento</label>
        <select id="osFormaPagamento">${formasPagamento.map(([v, l]) => `<option value="${v}" ${formaAtual === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </div>
      <button class="btn" id="osSalvarBtn">${osExistente ? 'Salvar OS' : 'Criar Ordem de Serviço'}</button>
      <div class="msg" id="osMsg"></div>
      ${osExistente ? `<button class="btn btn-secundario" id="osExcluirBtn" style="color:var(--erro); border-color:var(--erro); margin-top:10px;">Excluir esta OS</button>` : ''}
    </div>
    ${osExistente ? relatorioFotosHtml() : ''}
    ${osExistente && !osExistente.pago ? osCobrancaPixHtml(osExistente, clienteInfo) : ''}
    ${osExistente ? (osContexto.agendaId ? `
    <div class="card" id="osAgendamentoCard">
      <h3 style="font-size:15px;">Agendamento</h3>
      <p class="vazio" style="padding:8px 0;">Carregando...</p>
    </div>` : `
    <div class="card">
      <h3 style="font-size:15px;">Agendamento</h3>
      <p class="note" style="margin-top:-4px;">Esta OS ainda não tem data marcada. Escolha quando o serviço será feito.</p>
      <label>Data e hora</label>
      <input type="datetime-local" id="osAgDataHora">
      <div class="msg" id="osAgMsg"></div>
      <button class="btn btn-ambar" id="osConfirmarAgendaBtn">Confirmar agendamento</button>
    </div>`) : ''}
  `;

  document.getElementById('osVoltarBtn').addEventListener('click', voltarDoOS);
  if (clienteId) document.getElementById('osVerClienteBtn')?.addEventListener('click', () => irParaFichaCliente(clienteId));
  document.getElementById('osPago')?.addEventListener('change', (e) => {
    document.getElementById('osFormaPagamentoWrap').classList.toggle('hidden', !e.target.checked);
  });
  document.getElementById('osSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, () => osSalvar(osExistente ? osExistente.id : null)));
  document.getElementById('osExcluirBtn')?.addEventListener('click', (e) => comCarregamento(e.currentTarget, () => osExcluir(osExistente.id), 'Excluindo...'));
  document.getElementById('osConfirmarAgendaBtn')?.addEventListener('click', () => osConfirmarAgendamento(osExistente.id));
  // Custos/lucro são só da conta principal: ajudante (modoFuncionario) nunca
  // vê nem lança — ele já usa telas próprias (renderFuncOsDetalhe) sem valores,
  // e aqui a trava é dupla, inclusive sem consultar despesas.
  if (osExistente && !modoFuncionario) ligarEventosCustosOS(osExistente);
  if (osExistente) ligarEventosRelatorio(osExistente, clienteInfo);
  if (osExistente && !osExistente.pago) ligarEventosCobrancaPix(osExistente, clienteInfo);

  if (osExistente && osContexto.agendaId) {
    const { data: ag } = await supabaseClient.from('agenda').select('data_hora,status').eq('id', osContexto.agendaId).maybeSingle();
    const agCard = document.getElementById('osAgendamentoCard');
    if (agCard) {
      agCard.innerHTML = `
        <h3 style="font-size:15px;">Agendamento</h3>
        ${ag ? `<div class="sub-item">${agFormatarData(ag.data_hora)}</div><span class="status-tag status-${ag.status}">${ag.status}</span>` : '<p class="vazio">Compromisso não encontrado.</p>'}
        <div class="voltar-link" id="osVerCompromissoBtn" style="margin-top:10px;">Ver / editar compromisso →</div>
      `;
      document.getElementById('osVerCompromissoBtn').addEventListener('click', () => {
        agAgendaSelecionadaId = osContexto.agendaId;
        agModo = 'compromisso';
        agAtualizarDinamico();
      });
    }
  }
}

let osRelatorioFotos = { antes: [], depois: [] };

const RELATORIO_BENEFICIOS_PADRAO = [
  'Maior eficiência energética',
  'Ar mais limpo e saudável',
  'Redução de ruído no funcionamento',
  'Elimina fungos, bactérias e ácaros',
  'Prolonga a vida útil do equipamento',
  'Reduz o consumo de energia elétrica'
];

function relatorioFotosHtml() {
  if (!temAcessoCompleto()) {
    return `<div class="card">
      <h3 style="font-size:15px;">Relatório do serviço (PDF)</h3>
      <p class="note" style="margin-top:-4px;">Gere um relatório em PDF com fotos de antes e depois pro cliente. Recurso exclusivo do Plano Completo.</p>
    </div>`;
  }
  return `<div class="card" id="osRelatorioCard">
    <h3 style="font-size:15px;">Relatório do serviço (PDF)</h3>
    <p class="note" style="margin-top:-4px;">Monte um relatório em PDF com fotos de antes e depois pra mandar pro cliente. As fotos não ficam salvas no Cosmos Clima — só entram no PDF que você gerar.</p>

    <label>Fotos de antes</label>
    <input type="file" id="osFotosAntes" accept="image/*" multiple>
    <div id="osPreviewAntes" class="relatorio-preview"></div>
    <label style="margin-top:10px;">Fotos de depois</label>
    <input type="file" id="osFotosDepois" accept="image/*" multiple>
    <div id="osPreviewDepois" class="relatorio-preview"></div>

    <label style="margin-top:14px;">Benefícios do serviço prestado</label>
    <div class="relatorio-beneficios">
      ${RELATORIO_BENEFICIOS_PADRAO.map((b, i) => `
        <div class="checkbox-row" style="margin-top:6px;">
          <input type="checkbox" id="osBeneficio${i}" checked>
          <label for="osBeneficio${i}" style="font-size:13px;">${esc(b)}</label>
        </div>
      `).join('')}
    </div>
    <input type="text" id="osBeneficioExtra" placeholder="Outro benefício (opcional)" style="margin-top:8px;">

    <label style="margin-top:14px;">Observação do técnico (opcional)</label>
    <textarea id="osObservacaoTecnico" rows="3" placeholder="Ex.: recomendo nova manutenção em 6 meses..."></textarea>

    <button class="btn btn-ambar" id="osGerarRelatorioBtn" style="margin-top:14px;">Gerar relatório PDF</button>
    <div class="msg" id="osRelatorioMsg"></div>
  </div>`;
}

function ligarEventosRelatorio(ctx, cliente) {
  if (!temAcessoCompleto()) return;
  osRelatorioFotos = { antes: [], depois: [] };
  document.getElementById('osFotosAntes')?.addEventListener('change', (e) => relatorioAdicionarFotos(e, 'antes'));
  document.getElementById('osFotosDepois')?.addEventListener('change', (e) => relatorioAdicionarFotos(e, 'depois'));
  document.getElementById('osGerarRelatorioBtn')?.addEventListener('click', () => relatorioGerarPdf(ctx, cliente));
}

function relatorioRedimensionarImagem(arquivo) {
  return new Promise((resolve) => {
    const leitor = new FileReader();
    leitor.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const maxLado = 1000;
        let { width, height } = img;
        const larguraOriginal = width, alturaOriginal = height;
        if (width > maxLado || height > maxLado) {
          const escala = maxLado / Math.max(width, height);
          width = Math.round(width * escala);
          height = Math.round(height * escala);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width; canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.85), proporcao: larguraOriginal / alturaOriginal });
      };
      img.src = e.target.result;
    };
    leitor.readAsDataURL(arquivo);
  });
}

async function relatorioAdicionarFotos(evento, tipo) {
  const arquivos = Array.from(evento.target.files || []);
  for (const arquivo of arquivos) {
    const foto = await relatorioRedimensionarImagem(arquivo);
    osRelatorioFotos[tipo].push(foto);
  }
  evento.target.value = '';
  relatorioRenderPreview(tipo);
}

function relatorioRenderPreview(tipo) {
  const container = document.getElementById(tipo === 'antes' ? 'osPreviewAntes' : 'osPreviewDepois');
  if (!container) return;
  container.innerHTML = osRelatorioFotos[tipo].map((foto, i) => `
    <div class="relatorio-thumb">
      <img src="${foto.dataUrl}">
      <button type="button" data-remover="${tipo}:${i}">×</button>
    </div>
  `).join('');
  container.querySelectorAll('[data-remover]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [tipoRem, idx] = btn.getAttribute('data-remover').split(':');
      osRelatorioFotos[tipoRem].splice(Number(idx), 1);
      relatorioRenderPreview(tipoRem);
    });
  });
}

// --- Helpers de desenho do PDF ---
function relatorioDesenharFaixaGradiente(doc, x, y, largura, altura, corA, corB) {
  const passos = 40;
  for (let i = 0; i < passos; i++) {
    const t = i / (passos - 1);
    const r = Math.round(corA[0] + (corB[0] - corA[0]) * t);
    const g = Math.round(corA[1] + (corB[1] - corA[1]) * t);
    const b = Math.round(corA[2] + (corB[2] - corA[2]) * t);
    doc.setFillColor(r, g, b);
    doc.rect(x + (largura / passos) * i, y, largura / passos + 0.5, altura, 'F');
  }
}

function relatorioDesenharPill(doc, texto, x, y, corFundo, corTexto) {
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  const largura = doc.getTextWidth(texto) + 6;
  doc.setFillColor(...corFundo);
  doc.roundedRect(x, y, largura, 5.5, 2.5, 2.5, 'F');
  doc.setTextColor(...corTexto);
  doc.text(texto, x + 3, y + 3.9);
  return largura;
}

function relatorioTituloSecao(doc, texto, x, y, largura) {
  doc.setFillColor(37, 99, 235);
  doc.rect(x, y - 3.5, 3, 5, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text(texto, x + 6, y);
  doc.setDrawColor(226, 232, 240);
  doc.line(x, y + 3, x + largura, y + 3);
}

async function relatorioGerarPdf(ctx, cliente) {
  const msg = document.getElementById('osRelatorioMsg');
  if (!window.jspdf) { msg.className = 'msg erro'; msg.textContent = 'Não foi possível carregar o gerador de PDF. Verifique sua conexão e tente de novo.'; return; }
  msg.className = 'msg'; msg.textContent = 'Gerando PDF...';

  const beneficios = RELATORIO_BENEFICIOS_PADRAO.filter((_, i) => document.getElementById(`osBeneficio${i}`)?.checked);
  const beneficioExtra = document.getElementById('osBeneficioExtra')?.value.trim();
  if (beneficioExtra) beneficios.push(beneficioExtra);
  const observacao = document.getElementById('osObservacaoTecnico')?.value.trim();
  const emp = (empresaAtual.precos && empresaAtual.precos.dadosEmpresa) || {};
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  const largura = doc.internal.pageSize.getWidth();
  const altura = doc.internal.pageSize.getHeight();
  const margem = 15;
  const larguraUtil = largura - margem * 2;

  function novaPagina() {
    doc.addPage();
    return margem + 5;
  }
  function garantirEspaco(yAtual, precisa) {
    if (yAtual + precisa > altura - 18) return novaPagina();
    return yAtual;
  }

  // Cabeçalho com faixa em degradê
  relatorioDesenharFaixaGradiente(doc, 0, 0, largura, 32, [37, 99, 235], [6, 182, 212]);
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text(empresaAtual.nome_empresa || 'Cosmos Clima', margem, 15);
  doc.setFontSize(10.5);
  doc.setFont('helvetica', 'normal');
  doc.text('Relatório de Serviço', margem, 22);
  const contatoLinha = [emp.telefone, emp.email].filter(Boolean).join('  ·  ');
  if (contatoLinha) { doc.setFontSize(8.5); doc.text(contatoLinha, margem, 27.5); }

  let y = 45;

  // Card resumo do serviço
  const alturaResumo = 32;
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(226, 232, 240);
  doc.roundedRect(margem, y, larguraUtil, alturaResumo, 3, 3, 'FD');
  const colX = margem + 6;
  const col2X = margem + larguraUtil / 2 + 4;
  let ry = y + 8;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(100, 116, 139);
  doc.text('CLIENTE', colX, ry);
  doc.text('DATA', col2X, ry);
  ry += 5;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(11); doc.setTextColor(15, 23, 42);
  doc.text((cliente && cliente.nome) || '-', colX, ry);
  doc.text(new Date().toLocaleDateString('pt-BR'), col2X, ry);
  ry += 8;
  doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(100, 116, 139);
  doc.text('SERVIÇO REALIZADO', colX, ry);
  ry += 5;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(11); doc.setTextColor(15, 23, 42);
  const descricaoServico = (ctx && ctx.descricao) || document.getElementById('osDescricao')?.value || '-';
  doc.text(doc.splitTextToSize(descricaoServico, larguraUtil - 12), colX, ry);

  y += alturaResumo + 12;

  // Benefícios
  if (beneficios.length) {
    y = garantirEspaco(y, 10 + beneficios.length * 6);
    relatorioTituloSecao(doc, 'Benefícios do serviço prestado', margem, y, larguraUtil);
    y += 9;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10.5);
    doc.setTextColor(30, 41, 59);
    beneficios.forEach((b) => {
      y = garantirEspaco(y, 7);
      doc.setFillColor(16, 163, 74);
      doc.circle(margem + 1.5, y - 1.3, 1.5, 'F');
      doc.text(b, margem + 6, y);
      y += 6.5;
    });
    y += 4;
  }

  // Registro fotográfico
  const pares = Math.max(osRelatorioFotos.antes.length, osRelatorioFotos.depois.length);
  if (pares > 0) {
    y = garantirEspaco(y, 14);
    relatorioTituloSecao(doc, 'Registro fotográfico', margem, y, larguraUtil);
    y += 10;

    const larguraFoto = (larguraUtil - 6) / 2;
    const alturaFoto = 62;

    for (let i = 0; i < pares; i++) {
      y = garantirEspaco(y, alturaFoto + 12);
      const antes = osRelatorioFotos.antes[i];
      const depois = osRelatorioFotos.depois[i];
      [
        { foto: antes, x: margem, label: 'ANTES', cor: [100, 116, 139] },
        { foto: depois, x: margem + larguraFoto + 6, label: 'DEPOIS', cor: [16, 163, 74] }
      ].forEach(({ foto, x, label, cor }) => {
        doc.setFillColor(241, 245, 249);
        doc.setDrawColor(226, 232, 240);
        doc.roundedRect(x, y, larguraFoto, alturaFoto, 2, 2, 'FD');
        if (foto) {
          const proporcaoCaixa = larguraFoto / alturaFoto;
          let w = larguraFoto, h = alturaFoto;
          if (foto.proporcao > proporcaoCaixa) { h = larguraFoto / foto.proporcao; } else { w = alturaFoto * foto.proporcao; }
          const offX = x + (larguraFoto - w) / 2;
          const offY = y + (alturaFoto - h) / 2;
          doc.addImage(foto.dataUrl, 'JPEG', offX, offY, w, h);
        }
        relatorioDesenharPill(doc, label, x + 3, y + 3, cor, [255, 255, 255]);
      });
      y += alturaFoto + 8;
    }
    y += 2;
  }

  // Observações do técnico
  if (observacao) {
    y = garantirEspaco(y, 20);
    relatorioTituloSecao(doc, 'Observações do técnico', margem, y, larguraUtil);
    y += 9;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10.5);
    doc.setTextColor(30, 41, 59);
    const linhasObs = doc.splitTextToSize(observacao, larguraUtil - 4);
    y = garantirEspaco(y, linhasObs.length * 5.5 + 4);
    doc.text(linhasObs, margem, y);
    y += linhasObs.length * 5.5 + 6;
  }

  // Bloco de agradecimento / próximos passos
  y = garantirEspaco(y, 32);
  doc.setFillColor(239, 246, 255);
  doc.setDrawColor(191, 219, 254);
  doc.roundedRect(margem, y, larguraUtil, 28, 3, 3, 'FD');
  doc.setFillColor(37, 99, 235);
  doc.rect(margem, y, 2.2, 28, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(29, 78, 216);
  doc.text('Obrigado pela confiança!', margem + 8, y + 9);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9.5);
  doc.setTextColor(51, 65, 85);
  const textoAgradecimento = 'Foi um prazer cuidar do seu serviço. Em seguida enviaremos o link de pagamento e/ou a chave Pix para a finalização.';
  doc.text(doc.splitTextToSize(textoAgradecimento, larguraUtil - 12), margem + 8, y + 16);

  // Rodapé em todas as páginas
  const totalPaginas = doc.internal.getNumberOfPages();
  for (let p = 1; p <= totalPaginas; p++) {
    doc.setPage(p);
    doc.setDrawColor(226, 232, 240);
    doc.line(margem, altura - 14, largura - margem, altura - 14);
    doc.setFontSize(8);
    doc.setTextColor(148, 163, 184);
    doc.text('feito no Cosmos Clima', margem, altura - 9);
    const larguraTextoRodape = doc.getTextWidth('feito no Cosmos Clima ');
    doc.setFontSize(6.5);
    doc.text('by Estelar', margem + larguraTextoRodape, altura - 9);
    doc.setFontSize(8);
    doc.text(`Página ${p} de ${totalPaginas}`, largura - margem, altura - 9, { align: 'right' });
  }

  const nomeArquivo = `relatorio-${((cliente && cliente.nome) || 'servico').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${new Date().toISOString().slice(0, 10)}.pdf`;
  doc.save(nomeArquivo);
  msg.className = 'msg ok'; msg.textContent = 'PDF gerado!';
}

function osCobrancaPixHtml(osExistente, clienteInfo) {
  if (!temAcessoCompleto()) {
    return `<div class="card">
      <h3 style="font-size:15px;">Cobrança PIX</h3>
      <p class="note" style="margin-top:-4px;">Gere cobranças PIX pros seus clientes direto por aqui. Recurso exclusivo do Plano Completo.</p>
    </div>`;
  }
  if (!empresaAtual.asaas_api_key_cliente) {
    return `<div class="card">
      <h3 style="font-size:15px;">Cobrança PIX</h3>
      <p class="note" style="margin-top:-4px;">Pra gerar cobranças PIX direto pros seus clientes por aqui, cadastre sua chave de API do Asaas em Ajustes → Cobrança de clientes.</p>
    </div>`;
  }
  if (osExistente.pix_invoice_url) {
    return `<div class="card" id="osCobrancaPixCard">
      <h3 style="font-size:15px;">Cobrança PIX</h3>
      <p class="sub-item">Cobrança já gerada pra este serviço.</p>
      <div style="display:grid; gap:8px; margin-top:8px;">
        <button class="btn btn-secundario" id="osAbrirCobrancaBtn">Abrir cobrança</button>
        <button class="btn btn-secundario" id="osCopiarPixBtn">Copiar código PIX (copia e cola)</button>
        <button class="btn btn-secundario" id="osNovaCobrancaBtn">Gerar nova cobrança</button>
      </div>
      <div class="msg" id="osPixMsg"></div>
    </div>`;
  }
  return `<div class="card" id="osCobrancaPixCard">
    <h3 style="font-size:15px;">Cobrança PIX</h3>
    <p class="note" style="margin-top:-4px;">Gera um link e código PIX pra mandar pro cliente pagar este serviço direto na sua conta Asaas.</p>
    <label>CPF ou CNPJ do cliente</label>
    <input type="text" id="osPixCpfCnpj" placeholder="000.000.000-00" value="${esc((clienteInfo && clienteInfo.cpf_cnpj) || '')}">
    <button class="btn btn-ambar" id="osGerarCobrancaBtn" style="margin-top:10px;">Gerar cobrança PIX</button>
    <div class="msg" id="osPixMsg"></div>
  </div>`;
}

function ligarEventosCobrancaPix(osExistente, clienteInfo) {
  document.getElementById('osGerarCobrancaBtn')?.addEventListener('click', () => osGerarCobrancaPix(osExistente.id));
  document.getElementById('osNovaCobrancaBtn')?.addEventListener('click', () => osGerarCobrancaPix(osExistente.id, true));
  document.getElementById('osAbrirCobrancaBtn')?.addEventListener('click', () => window.open(osExistente.pix_invoice_url, '_blank'));
  document.getElementById('osCopiarPixBtn')?.addEventListener('click', () => {
    const ta = document.createElement('textarea');
    ta.value = osExistente.pix_copia_cola || osExistente.pix_invoice_url;
    document.body.appendChild(ta); ta.select();
    try { navigator.clipboard.writeText(ta.value); } catch (e) { try { document.execCommand('copy'); } catch (e2) {} }
    document.body.removeChild(ta);
    const msg = document.getElementById('osPixMsg');
    msg.className = 'msg ok'; msg.textContent = 'Copiado!';
  });
}

async function osGerarCobrancaPix(osId, forcarNova) {
  const msg = document.getElementById('osPixMsg');
  const cpfCnpjEl = document.getElementById('osPixCpfCnpj');
  const cpfCnpj = cpfCnpjEl ? cpfCnpjEl.value.replace(/[^\d]/g, '') : null;
  if (!forcarNova && cpfCnpjEl && (!cpfCnpj || (cpfCnpj.length !== 11 && cpfCnpj.length !== 14))) {
    msg.className = 'msg erro'; msg.textContent = 'Digite um CPF ou CNPJ válido.'; return;
  }
  msg.className = 'msg'; msg.textContent = 'Gerando cobrança...';
  try {
    const { data, error } = await supabaseClient.functions.invoke('criar-cobranca-cliente', {
      body: { osId, cpfCnpj: cpfCnpj || undefined }
    });
    if (error) {
      let corpo = null;
      try { corpo = await error.context?.json(); } catch (_) {}
      msg.className = 'msg erro'; msg.textContent = 'Erro: ' + (corpo?.error || error.message);
      return;
    }
    if (data?.error) { msg.className = 'msg erro'; msg.textContent = 'Erro: ' + data.error; return; }
    msg.className = 'msg ok'; msg.textContent = 'Cobrança gerada!';
    setTimeout(() => agAtualizarDinamico(), 600);
  } catch (e) {
    msg.className = 'msg erro'; msg.textContent = 'Erro de conexão: ' + e.message;
  }
}

async function voltarDoOS() {
  if (osContexto.agendaId) { agAgendaSelecionadaId = osContexto.agendaId; agModo = 'compromisso'; agAtualizarDinamico(); }
  else if (osContexto.clienteId) { await irParaFichaCliente(osContexto.clienteId); }
  else { agModo = 'calendario'; agAtualizarDinamico(); }
}

async function osCriarCompromissoVinculado(osId, dataHoraStr) {
  const itens = osContexto._itensSnapshot || [];
  const tituloResumo = itens[0] ? itens[0].titulo : 'Serviço';
  const resumoMin = tituloResumo.toLowerCase();
  const tipoAgenda = osContexto.contratoId ? 'manutencao' : (resumoMin.includes('instala') ? 'instalacao' : (resumoMin.includes('manuten') ? 'manutencao' : 'outro'));
  const { data: novoCompromisso, error } = await supabaseClient.from('agenda').insert({
    empresa_id: empresaAtual.id,
    cliente_id: osContexto.clienteId,
    titulo: (osContexto.clienteNome ? osContexto.clienteNome + ' — ' : '') + tituloResumo,
    tipo: tipoAgenda,
    data_hora: new Date(dataHoraStr).toISOString(),
    observacoes: ''
  }).select().single();
  if (error) return { error };
  sincronizarGoogleCalendar({ acao: 'criar', agendaId: novoCompromisso.id });
  await supabaseClient.from('ordens_servico').update({ agenda_id: novoCompromisso.id }).eq('id', osId);
  osContexto.agendaId = novoCompromisso.id;
  return { data: novoCompromisso };
}

async function osConfirmarAgendamento(osId) {
  const msgEl = document.getElementById('osAgMsg');
  const dataHora = document.getElementById('osAgDataHora').value;
  if (!dataHora) { msgEl.className = 'msg erro'; msgEl.textContent = 'Escolha a data e hora.'; return; }
  const { error } = await osCriarCompromissoVinculado(osId, dataHora);
  if (error) { msgEl.className = 'msg erro'; msgEl.textContent = 'Erro ao agendar.'; return; }
  msgEl.className = 'msg ok'; msgEl.textContent = 'Agendado!';
  setTimeout(() => agAtualizarDinamico(), 500);
}

async function osSalvar(osId) {
  const msg = document.getElementById('osMsg');
  const pago = document.getElementById('osPago').checked;
  const formaPagamento = pago ? document.getElementById('osFormaPagamento').value : null;
  let dataPagamento = null;
  if (pago) {
    if (osId) {
      const { data: atual } = await supabaseClient.from('ordens_servico').select('pago,data_pagamento').eq('id', osId).single();
      dataPagamento = (atual && atual.pago && atual.data_pagamento) ? atual.data_pagamento : new Date().toISOString();
    } else {
      dataPagamento = new Date().toISOString();
    }
  }
  const origemLabel = osContexto.contratoId ? 'Contrato de manutenção' : 'Orçamento';
  const payload = {
    empresa_id: empresaAtual.id,
    cliente_id: osContexto.clienteId || null,
    agenda_id: osContexto.agendaId || null,
    orcamento_id: osContexto.orcamentoId || null,
    contrato_id: osContexto.contratoId || null,
    descricao: origemLabel + (osContexto.clienteNome ? ' — ' + osContexto.clienteNome : ''),
    valor: parseFloat(document.getElementById('osValor').value) || 0,
    observacoes: document.getElementById('osObs').value.trim(),
    status: document.getElementById('osStatus') ? document.getElementById('osStatus').value : 'aberta',
    pago,
    forma_pagamento: formaPagamento,
    data_pagamento: dataPagamento
  };
  if (!osId) payload.dados = { items: osContexto._itensSnapshot || [] };

  let error, novoId = osId;
  if (osId) {
    ({ error } = await supabaseClient.from('ordens_servico').update(payload).eq('id', osId));
  } else {
    const { data, error: erroInsercao } = await supabaseClient.from('ordens_servico').insert(payload).select().single();
    error = erroInsercao;
    if (data) novoId = data.id;
  }
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar OS: ' + (error.message || 'erro desconhecido'); console.error('Erro ao salvar OS:', error); return; }

  if (osId) {
    const checkboxesEquip = Array.from(document.querySelectorAll('[data-eq-check]'));
    if (checkboxesEquip.length) {
      const selecionados = checkboxesEquip.filter(c => c.checked).map(c => c.getAttribute('data-eq-check'));
      await eqOsSincronizarSelecao(osId, selecionados);
    }
    if (payload.status === 'concluida') {
      // Function segura no banco: confere no servidor que a OS e os equipamentos são da mesma
      // empresa/cliente, cadastra equipamento novo se a origem for instalação, e só cria
      // histórico novo (nunca duplica) — ver auditoria da Etapa 3.
      const { data: resultadoSync, error: erroSync } = await supabaseClient.rpc('sincronizar_historico_equipamentos_os', {
        p_os_id: osId,
        p_tipo_servico: osContexto._tipoServicoOrigem || 'outro',
        p_descricao: payload.descricao,
        p_observacoes: payload.observacoes
      });
      if (erroSync) console.warn('Erro ao sincronizar histórico de equipamentos:', erroSync);
      else if (resultadoSync) {
        const partes = [];
        if (resultadoSync.equipamentos_criados > 0) partes.push(`${resultadoSync.equipamentos_criados} equipamento(s) cadastrado(s) automaticamente`);
        if (resultadoSync.historico_criado > 0) partes.push(`histórico registrado em ${resultadoSync.historico_criado} equipamento(s)`);
        if (partes.length) mostrarToast(partes.join(' · ') + '.', 'sucesso');
      }
    }
  }

  osContexto.osId = novoId;

  // O compromisso vinculado à OS acompanha o status dela (sem precisar "fechar" separado)
  if (osId && payload.agenda_id) {
    await osSincronizarAgendaComStatus(payload.agenda_id, payload.status);
  }

  let mensagemFinal = 'Salvo!';
  if (!osId) {
    avancarTour('os');
    const dataHoraCriacao = document.getElementById('osDataHoraCriacao')?.value;
    if (dataHoraCriacao) {
      const { error: erroAgenda } = await osCriarCompromissoVinculado(novoId, dataHoraCriacao);
      mensagemFinal = erroAgenda ? 'OS criada, mas houve um erro ao agendar. Tente agendar na tela seguinte.' : 'Ordem de Serviço criada e agendada!';
    } else {
      mensagemFinal = 'Ordem de Serviço criada! Agende quando souber a data.';
    }
  }

  msg.className = 'msg ok'; msg.textContent = mensagemFinal;
  setTimeout(() => agAtualizarDinamico(), 500);
}

async function osSincronizarAgendaComStatus(agendaId, statusOS) {
  const { data: ag } = await supabaseClient.from('agenda').select('status').eq('id', agendaId).maybeSingle();
  if (!ag || ag.status === 'cancelado') return;
  const novo = statusOS === 'concluida' ? 'concluido' : 'agendado';
  if (ag.status === novo) return;
  const { error } = await supabaseClient.from('agenda').update({ status: novo }).eq('id', agendaId);
  if (!error) sincronizarGoogleCalendar({ acao: 'atualizar', agendaId });
}

// Corrige compromissos antigos: OS já concluída cujo compromisso vinculado ficou "agendado".
let agReconciliado = false;
async function agReconciliarComOS() {
  if (agReconciliado) return;
  agReconciliado = true;
  try {
    const { data: osConc } = await supabaseClient.from('ordens_servico').select('agenda_id').eq('empresa_id', empresaAtual.id).eq('status', 'concluida').not('agenda_id', 'is', null);
    const ids = (osConc || []).map(o => o.agenda_id);
    if (!ids.length) return;
    await supabaseClient.from('agenda').update({ status: 'concluido' }).in('id', ids).eq('status', 'agendado');
  } catch (e) { console.warn('Reconciliação agenda/OS falhou:', e); }
}

async function osExcluir(osId) {
  if (!(await confirmarAcao('Excluir esta ordem de serviço? Essa ação não pode ser desfeita.'))) return;
  const msg = document.getElementById('osMsg');
  const { error } = await supabaseClient.from('ordens_servico').delete().eq('id', osId);
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao excluir.'; return; }
  await voltarDoOS();
}

/* ===================== CALCULADORA DE ORÇAMENTO AVULSO ===================== */

let avItems = [];
let avNextId = 1;
let avPrecosNaoSalvos = false; // preços do orçamento editados e ainda não gravados
let avClientesCache = [];
let avOrcamentoSalvoId = null;
let avEmitidoEm = null; // data de emissão (ISO) preservada ao editar um orçamento salvo
let avEdicao = null; // { id, clienteId, nome, osId, pago } quando estamos editando um orçamento já salvo
let avClienteSelecionadoId = ''; // cliente escolhido na proposta (o <select> só é populado ao gerar)

/* Rascunho local do orçamento NOVO (não vale pra edição de orçamento salvo):
   salvo automaticamente no aparelho (localStorage) enquanto edita, pra não perder
   o trabalho ao sair da tela. A chave leva o id da empresa, então rascunho de outra
   empresa nunca é restaurado aqui. Nada é gravado no banco como rascunho.
   Limpo ao salvar o orçamento com sucesso ou ao descartar no aviso. */
function avRascunhoChave() {
  return empresaAtual && empresaAtual.id ? 'cosmos_rascunho_orcamento_v1:' + empresaAtual.id : null;
}
function avRascunhoLimpar() {
  const chave = avRascunhoChave();
  try { if (chave) localStorage.removeItem(chave); } catch (e) { /* aparelho sem storage: segue sem rascunho */ }
  const banner = document.getElementById('avRascunhoBanner');
  if (banner) banner.classList.add('hidden');
}
function avItemSemId(it) {
  const copia = Object.assign({}, it); delete copia.id;
  copia.evaps = (it.evaps || []).map(ev => { const e = Object.assign({}, ev); delete e.id; return e; });
  return copia;
}
function avRascunhoAgendar() {
  if (avEdicao) return; // edição de orçamento salvo não mexe no rascunho do novo
  avRascunhoSalvar(); // síncrono e pequeno: sair da tela logo após digitar não perde a última alteração
}
function avRascunhoSalvar() {
  const chave = avRascunhoChave();
  if (!chave || avEdicao || !document.getElementById('avDescontoValor')) return;
  const desconto = { tipo: document.getElementById('avDescontoTipo').value, valor: document.getElementById('avDescontoValor').value };
  const clienteNome = document.getElementById('avClienteNome').value;
  const validadeDias = document.getElementById('avValidadeDias').value;
  // Formulário intocado (item padrão, sem desconto/cliente) não vira rascunho.
  const padrao = avItemSemId({ tipo: 'instalacao', sistema: 'split', porte: '12000', dificuldade: 'medio', metros: 3, suporte: false, eletrica220: false, condBtus: 18000, evaps: [], pecasDesc: '', pecas: 0, extraDesc: '', extraValor: 0 });
  const intocado = avItems.length === 1 && JSON.stringify(avItemSemId(avItems[0])) === JSON.stringify(padrao)
    && !(parseFloat(desconto.valor) > 0) && !avClienteSelecionadoId && !clienteNome.trim()
    && (!validadeDias || parseInt(validadeDias) === 7);
  if (intocado) { avRascunhoLimpar(); return; }
  try {
    localStorage.setItem(chave, JSON.stringify({
      empresaId: empresaAtual.id,
      clienteId: avClienteSelecionadoId || '',
      clienteNome: clienteNome,
      validadeDias: validadeDias,
      desconto: desconto,
      items: avItems.map(avItemSemId),
      salvoEm: new Date().toISOString()
    }));
  } catch (e) { /* storage cheio/indisponível: o orçamento segue normal, só sem rascunho */ }
}
// Lê e valida o rascunho desta empresa; devolve null se não houver ou estiver inválido.
function avRascunhoLer() {
  const chave = avRascunhoChave();
  if (!chave) return null;
  let r = null;
  try { r = JSON.parse(localStorage.getItem(chave) || 'null'); } catch (e) { r = null; }
  if (!r || r.empresaId !== empresaAtual.id || !Array.isArray(r.items)) return null;
  const tipos = ['instalacao', 'manutencao', 'higienizacao'];
  const sistemas = ['split', 'cassete', 'pisoteto', 'dutado', 'multi', 'vrf'];
  const dificuldades = ['facil', 'medio', 'dificil'];
  const evapTipos = ['hiwall', 'cassete', 'pisoteto', 'dutado'];
  r.items = r.items.map(it => {
    const base = novoItemAvulso();
    if (!it || typeof it !== 'object') return base;
    if (tipos.includes(it.tipo)) base.tipo = it.tipo;
    if (sistemas.includes(it.sistema)) base.sistema = it.sistema;
    if (typeof it.porte === 'string' && it.porte) base.porte = it.porte;
    if (dificuldades.includes(it.dificuldade)) base.dificuldade = it.dificuldade;
    base.metros = parseFloat(it.metros) || 0;
    base.suporte = !!it.suporte;
    base.eletrica220 = !!it.eletrica220;
    base.condBtus = parseFloat(it.condBtus) || 0;
    base.pecasDesc = typeof it.pecasDesc === 'string' ? it.pecasDesc.slice(0, 200) : '';
    base.pecas = parseFloat(it.pecas) || 0;
    base.extraDesc = typeof it.extraDesc === 'string' ? it.extraDesc.slice(0, 200) : '';
    base.extraValor = parseFloat(it.extraValor) || 0;
    base.evaps = (Array.isArray(it.evaps) ? it.evaps : []).map(ev => ({
      id: avNextId++,
      tipo: ev && evapTipos.includes(ev.tipo) ? ev.tipo : 'hiwall',
      btus: parseFloat(ev && ev.btus) || 0,
      metros: parseFloat(ev && ev.metros) || 0
    }));
    return base;
  });
  r.clienteId = typeof r.clienteId === 'string' ? r.clienteId : '';
  r.clienteNome = typeof r.clienteNome === 'string' ? r.clienteNome.slice(0, 200) : '';
  return r;
}

function money(v) { return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }

function novoItemAvulso() {
  return { id: avNextId++, qtd: 1, tipo: 'instalacao', sistema: 'split', porte: '12000', dificuldade: 'medio', metros: 3, suporte: false, eletrica220: false, condBtus: 18000, evaps: [], pecasDesc: '', pecas: 0, extraDesc: '', extraValor: 0 };
}

function renderAvulso() {
  avPrecosNaoSalvos = false;
  avEdicao = null;
  avEmitidoEm = null;
  avClienteSelecionadoId = '';
  const rascunho = (arguments[0] && arguments[0].semRascunho) ? null : avRascunhoLer();
  avItems = rascunho ? rascunho.items : [novoItemAvulso()];
  const c = Object.assign({}, VALORES_PADRAO, empresaAtual.precos.config);
  const emp = empresaAtual.precos.dadosEmpresa;

  document.getElementById("conteudo").innerHTML = `
    <div id="avEditor">
      <div class="card hidden" id="avEdicaoBanner" style="border-left:4px solid var(--ambar, #f59e0b);"></div>
      <div class="card hidden" id="avRascunhoBanner" style="border-left:4px solid var(--ambar, #f59e0b);"></div>
      <div class="card">
        <details>
          <summary>Configurações de preço (valores médios, ajuste aqui)</summary>
          <div class="price-grid">
            <span>Mão de obra base — Instalação (R$)</span><input type="number" id="baseInstalacao" value="${c.baseInstalacao}">
            <span>Mão de obra base — Manutenção (R$)</span><input type="number" id="baseManutencao" value="${c.baseManutencao}">
            <span>Mão de obra base — Higienização (R$)</span><input type="number" id="baseHigienizacao" value="${c.baseHigienizacao}">
            <span>Adicional — 9.000 (R$)</span><input type="number" id="add9000" value="${c.add9000}">
            <span>Adicional — 12.000 (R$)</span><input type="number" id="add12000" value="${c.add12000}">
            <span>Adicional — 18.000 (R$)</span><input type="number" id="add18000" value="${c.add18000}">
            <span>Adicional — 24.000 (R$)</span><input type="number" id="add24000" value="${c.add24000}">
            <span>Adicional — 30.000 (R$)</span><input type="number" id="add30000" value="${c.add30000}">
            <span>Adicional — 36.000+ (R$)</span><input type="number" id="add36000" value="${c.add36000}">
            <span>Multiplicador dificuldade — Médio</span><input type="number" id="multMedio" value="${c.multMedio}" step="0.01">
            <span>Multiplicador dificuldade — Difícil</span><input type="number" id="multDificil" value="${c.multDificil}" step="0.01">
            <span>Adicional mão de obra — Cassete (R$)</span><input type="number" id="addCassete" value="${c.addCassete}">
            <span>Adicional mão de obra — Piso Teto (R$)</span><input type="number" id="addPisoTeto" value="${c.addPisoTeto}">
            <span>Adicional mão de obra — Dutado (R$)</span><input type="number" id="addDutado" value="${c.addDutado}">
            <span>Mão de obra da condensadora — Multi Split (R$)</span><input type="number" id="baseCondMulti" value="${c.baseCondMulti}">
            <span>Mão de obra da condensadora — VRF (R$)</span><input type="number" id="baseCondVrf" value="${c.baseCondVrf}">
            <span>Preço por metro de tubulação (R$)</span><input type="number" id="precoMetro" value="${c.precoMetro}">
            <span>Suporte extra — fixo (R$)</span><input type="number" id="precoSuporte" value="${c.precoSuporte}">
            <span>Elétrica 220V — fixo (R$)</span><input type="number" id="precoEletrica" value="${c.precoEletrica}">
            <span>Materiais base — instalação (R$)</span><input type="number" id="materiaisInstalacao" value="${c.materiaisInstalacao}">
            <span>Insumos — manutenção/higienização (R$)</span><input type="number" id="materiaisManutencao" value="${c.materiaisManutencao}">
          </div>
          <div class="note" id="avPrecosStatus">Alterações nos preços só são gravadas ao tocar em "Salvar preços".</div>
          <button class="btn" id="avSalvarPrecosBtn" type="button">Salvar preços</button>
          <div class="voltar-link" id="restaurarPadraoBtn" style="margin-top:8px;">Restaurar valores padrão de fábrica</div>
        </details>
      </div>

      <div id="avItemsContainer"></div>
      <button class="add-btn" id="avAddItemBtn">+ Adicionar item ao orçamento</button>

      <div class="card">
        <label style="margin-top:0;">Desconto para pagamento à vista (opcional)</label>
        <div class="price-grid" style="grid-template-columns: 1fr 1fr;">
          <select id="avDescontoTipo"><option value="percentual">Percentual (%)</option><option value="fixo">Valor fixo (R$)</option></select>
          <input type="number" id="avDescontoValor" min="0" step="0.5" value="0" placeholder="0">
        </div>
      </div>

      <div class="result">
        <div class="label">Valor total do orçamento</div>
        <div class="value" id="avTotalValue">R$ 0,00</div>
        <div class="breakdown" id="avBreakdown"></div>
        <div id="avDescontoResumo" class="hidden"></div>
      </div>

      <div class="note">Estimativa de referência. Confirme sempre com vistoria.</div>
      <button class="btn btn-ambar" id="avGerarClienteBtn">Gerar orçamento para o cliente</button>
    </div>

    <div id="avClientView" class="hidden">
      <div class="proposal">
        <div class="proposal-header">
          <div class="brand">${esc(empresaAtual.nome_empresa)}</div>
          <div class="tagline">Orçamento de serviço</div>
          <div class="proposal-numero" id="avProposalNumero"></div>
        </div>
        <div class="proposal-meta">
          <label>Cliente cadastrado</label>
          <select id="avClienteSelect"><option value="">— selecionar cliente —</option></select>
          <label>Nome exibido no orçamento</label>
          <input type="text" id="avClienteNome" placeholder="Ex: João Silva">
          <label>Validade da proposta (dias)</label>
          <input type="number" id="avValidadeDias" value="7" min="1">
        </div>
        <div class="proposal-items" id="avProposalItems"></div>
        <div class="proposal-total"><span class="lbl">Total</span><span class="val" id="avProposalTotal">R$ 0,00</span></div>
        <div class="proposal-total-desconto hidden" id="avProposalTotalDesconto"><span class="lbl">À vista (com desconto)</span><span class="val" id="avProposalTotalComDesconto">R$ 0,00</span></div>
        <div class="proposal-condicoes" id="avProposalCondicoes"></div>
        <div class="proposal-footer" id="avProposalFooter"></div>
        <div class="proposal-marca">feito no Cosmos Clima <span class="marca-by">by Estelar</span></div>
      </div>
      <div class="action-row">
        <button class="btn btn-secundario" id="avNovaAbaBtn">Salvar / imprimir PDF</button>
        <button class="btn btn-secundario" id="avWhatsappBtn">Texto p/ WhatsApp</button>
      </div>
      <textarea id="avWhatsappText" class="hidden" readonly></textarea>

      <div class="card" style="margin-top:14px;">
        <button class="btn" id="avSalvarOrcamentoBtn">Salvar orçamento no histórico do cliente</button>
        <div class="msg" id="avSalvarMsg"></div>
        <div id="avAgendarBox" class="hidden" style="margin-top:10px; padding-top:14px; border-top:1px solid var(--cinza-linha);">
          <p class="note" style="margin-top:0;">Cliente aprovou? Continue pra criar a Ordem de Serviço e agendar a visita.</p>
          <button class="btn btn-ambar" id="avIrParaOSBtn">Criar Ordem de Serviço</button>
        </div>
      </div>

      <div class="voltar-link" id="avVoltarBtn">← Voltar para edição</div>
      <div class="voltar-link hidden" id="avVoltarClienteBtn">← Voltar para o cliente</div>
    </div>
  `;

  ligarEventosAvulso();
  if (rascunho) {
    avClienteSelecionadoId = rascunho.clienteId;
    document.getElementById('avClienteNome').value = rascunho.clienteNome;
    if (rascunho.validadeDias) document.getElementById('avValidadeDias').value = rascunho.validadeDias;
    if (rascunho.desconto) {
      document.getElementById('avDescontoTipo').value = rascunho.desconto.tipo === 'fixo' ? 'fixo' : 'percentual';
      document.getElementById('avDescontoValor').value = rascunho.desconto.valor || 0;
    }
    const quando = rascunho.salvoEm && !isNaN(new Date(rascunho.salvoEm))
      ? ' salvo neste aparelho em ' + new Date(rascunho.salvoEm).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : ' salvo neste aparelho';
    const banner = document.getElementById('avRascunhoBanner');
    banner.innerHTML = '<b>Rascunho restaurado</b>' + (rascunho.clienteNome ? ' · ' + esc(rascunho.clienteNome) : '') +
      '<div class="note" style="margin-top:6px;">Você tinha um orçamento não salvo' + quando + '. Continue de onde parou ou descarte pra começar do zero.</div>' +
      '<div class="voltar-link" id="avDescartarRascunhoBtn" style="margin-top:8px;">Descartar rascunho</div>';
    banner.classList.remove('hidden');
    document.getElementById('avDescartarRascunhoBtn').addEventListener('click', async () => {
      if (!(await confirmarAcao('Descartar o rascunho e começar um orçamento do zero?', { titulo: 'Descartar rascunho', textoConfirmar: 'Descartar' }))) return;
      avRascunhoLimpar();
      avClienteSelecionadoId = '';
      avItems = [novoItemAvulso()];
      document.getElementById('avClienteNome').value = '';
      document.getElementById('avClienteSelect').value = '';
      document.getElementById('avValidadeDias').value = 7;
      document.getElementById('avDescontoTipo').value = 'percentual';
      document.getElementById('avDescontoValor').value = 0;
      avRenderItems();
    });
  }
  avRenderItems();
}

function construirConfigEstruturado(raw) {
  return {
    baseInstalacao: raw.baseInstalacao, baseManutencao: raw.baseManutencao, baseHigienizacao: raw.baseHigienizacao,
    add: { '9000': raw.add9000, '12000': raw.add12000, '18000': raw.add18000, '24000': raw.add24000, '30000': raw.add30000, '36000': raw.add36000 },
    multMedio: raw.multMedio || 1, multDificil: raw.multDificil || 1,
    precoMetro: raw.precoMetro, precoSuporte: raw.precoSuporte, precoEletrica: raw.precoEletrica,
    materiaisInstalacao: raw.materiaisInstalacao, materiaisManutencao: raw.materiaisManutencao,
    addCassete: raw.addCassete ?? VALORES_PADRAO.addCassete, addPisoTeto: raw.addPisoTeto ?? VALORES_PADRAO.addPisoTeto, addDutado: raw.addDutado ?? VALORES_PADRAO.addDutado,
    baseCondMulti: raw.baseCondMulti ?? VALORES_PADRAO.baseCondMulti, baseCondVrf: raw.baseCondVrf ?? VALORES_PADRAO.baseCondVrf
  };
}

function avCfg() {
  const ids = ['baseInstalacao','baseManutencao','baseHigienizacao','add9000','add12000','add18000','add24000','add30000','add36000','multMedio','multDificil','addCassete','addPisoTeto','addDutado','baseCondMulti','baseCondVrf','precoMetro','precoSuporte','precoEletrica','materiaisInstalacao','materiaisManutencao'];
  const c = {};
  ids.forEach(id => { c[id] = parseFloat(document.getElementById(id).value) || 0; });
  const estruturado = construirConfigEstruturado(c);
  estruturado._raw = c;
  return estruturado;
}

const AV_SISTEMAS = { split: 'Split Hi-Wall', cassete: 'Cassete', pisoteto: 'Piso Teto', dutado: 'Dutado (com duto)', multi: 'Multi Split', vrf: 'VRF' };
const AV_EVAP_TIPOS = { hiwall: 'Hi-Wall', cassete: 'Cassete', pisoteto: 'Piso Teto', dutado: 'Dutado' };
const AV_PORTES_SPLIT = ['9000', '12000', '18000', '24000', '30000', '36000'];
const AV_PORTES_GRANDES = ['9000', '12000', '18000', '24000', '30000', '36000', '48000', '60000'];

function avFmtBtus(n) { return (parseFloat(n) || 0).toLocaleString('pt-BR'); }
function avEhMulti(it) { return it.sistema === 'multi' || it.sistema === 'vrf'; }

// Adicional de mão de obra pela capacidade (faixas da tabela de preços; acima de 30.000 usa a faixa 36.000+)
function avAdicionalBtus(btus, c) {
  const n = parseFloat(btus) || 0;
  if (n <= 9000) return c.add['9000'] || 0;
  if (n <= 12000) return c.add['12000'] || 0;
  if (n <= 18000) return c.add['18000'] || 0;
  if (n <= 24000) return c.add['24000'] || 0;
  if (n <= 30000) return c.add['30000'] || 0;
  return c.add['36000'] || 0;
}
function avAdicionalTipo(chave, c) {
  return chave === 'cassete' ? (c.addCassete || 0) : chave === 'pisoteto' ? (c.addPisoTeto || 0) : chave === 'dutado' ? (c.addDutado || 0) : 0;
}

// Quantidade de máquinas iguais agrupadas neste item (orçamentos antigos não têm o campo = 1).
function avQtd(it) { return Math.min(999, Math.max(1, parseInt(it && it.qtd) || 1)); }

function avCalcItem(it, c) {
  const sistema = it.sistema || 'split';
  const baseServico = it.tipo === 'instalacao' ? c.baseInstalacao : (it.tipo === 'manutencao' ? c.baseManutencao : c.baseHigienizacao);
  const multDif = it.dificuldade === 'medio' ? c.multMedio : (it.dificuldade === 'dificil' ? c.multDificil : 1);
  let maoDeObra = 0, materiais = 0;
  if (avEhMulti(it)) {
    const evaps = it.evaps || [];
    const baseCond = it.tipo === 'instalacao' ? (sistema === 'vrf' ? c.baseCondVrf : c.baseCondMulti) : baseServico;
    maoDeObra = (baseCond + avAdicionalBtus(it.condBtus, c)) * multDif;
    evaps.forEach(ev => { maoDeObra += (baseServico + avAdicionalBtus(ev.btus, c) + avAdicionalTipo(ev.tipo, c)) * multDif; });
    if (it.tipo === 'instalacao') {
      materiais = evaps.reduce((t, ev) => t + c.materiaisInstalacao + (parseFloat(ev.metros) || 0) * c.precoMetro, 0)
        + (it.suporte ? c.precoSuporte : 0) + (it.eletrica220 ? c.precoEletrica : 0);
    } else { materiais = c.materiaisManutencao * (evaps.length + 1); }
  } else {
    maoDeObra = (baseServico + avAdicionalBtus(it.porte, c) + avAdicionalTipo(sistema, c)) * multDif;
    if (it.tipo === 'instalacao') {
      const tubulacaoCusto = (it.metros || 0) * c.precoMetro;
      const suporteCusto = it.suporte ? c.precoSuporte : 0;
      const eletricaCusto = it.eletrica220 ? c.precoEletrica : 0;
      materiais = c.materiaisInstalacao + tubulacaoCusto + suporteCusto + eletricaCusto;
    } else { materiais = c.materiaisManutencao; }
  }
  const pecasValor = it.tipo === 'manutencao' ? (parseFloat(it.pecas) || 0) : 0;
  const extraValor = parseFloat(it.extraValor) || 0;
  const qtd = avQtd(it);
  const unitario = maoDeObra + materiais + pecasValor + extraValor;
  return { maoDeObra: maoDeObra * qtd, materiais: materiais * qtd, pecas: pecasValor * qtd, extra: extraValor * qtd, qtd, unitario, total: unitario * qtd };
}

// Simultaneidade = soma das evaporadoras ÷ capacidade da condensadora
function avSimultaneidade(it) {
  const cond = parseFloat(it.condBtus) || 0;
  const soma = (it.evaps || []).reduce((t, ev) => t + (parseFloat(ev.btus) || 0), 0);
  return { cond, soma, pct: cond > 0 ? Math.round((soma / cond) * 100) : 0 };
}
function avSimHtml(it) {
  if (!(it.evaps || []).length) return 'Adicione as evaporadoras para ver a simultaneidade do sistema.';
  const r = avSimultaneidade(it);
  if (!r.cond) return 'Informe a capacidade da condensadora para calcular a simultaneidade.';
  return `Simultaneidade do sistema: <b style="font-size:17px;">${r.pct}%</b><div style="font-size:12px;opacity:.8;margin-top:2px;">Evaporadoras ${avFmtBtus(r.soma)} ÷ condensadora ${avFmtBtus(r.cond)} BTUs</div>` +
    (r.pct > 130 ? '<div style="font-size:12px;margin-top:4px;color:var(--erro);">Acima de 130% — confira o limite de simultaneidade do fabricante.</div>' : '');
}
// Ao trocar o tipo de equipamento: ajusta porte e, em multi/VRF, já cria 2 evaporadoras para começar
function avAplicarSistema(it) {
  if (avEhMulti(it)) {
    if (!(it.evaps || []).length) {
      const vrf = it.sistema === 'vrf';
      it.condBtus = vrf ? 48000 : 18000;
      it.evaps = [0, 1].map(() => avNovaEvap(vrf ? 24000 : 9000));
    }
  } else {
    const lista = it.sistema === 'split' ? AV_PORTES_SPLIT : AV_PORTES_GRANDES;
    if (!lista.includes(it.porte)) it.porte = '36000';
  }
}
function avNovaEvap(btus) { return { id: avNextId++, tipo: 'hiwall', btus: btus || 9000, metros: 3 }; }

function avTipoLabel(t) { return t === 'instalacao' ? 'Instalação' : (t === 'manutencao' ? 'Manutenção' : 'Higienização'); }

function avRenderItems() {
  const container = document.getElementById('avItemsContainer');
  container.innerHTML = '';
  const optSel = (obj, atual) => Object.keys(obj).map(k => `<option value="${k}" ${atual === k ? 'selected' : ''}>${obj[k]}</option>`).join('');
  avItems.forEach((it, idx) => {
    const sis = it.sistema || 'split';
    const multi = avEhMulti(it);
    const inst = it.tipo === 'instalacao';
    const div = document.createElement('div');
    div.className = 'item-card';
    let sistemaHtml;
    if (!multi) {
      const lista = sis === 'split' ? AV_PORTES_SPLIT : AV_PORTES_GRANDES;
      sistemaHtml = `<label>Porte do aparelho (BTUs)</label><select data-field="porte" data-id="${it.id}">` +
        lista.map(v => `<option value="${v}" ${it.porte === v ? 'selected' : ''}>${(v === '36000' && sis === 'split') ? '36.000+' : avFmtBtus(v)}</option>`).join('') + `</select>`;
    } else {
      const evHtml = (it.evaps || []).map((ev, i) =>
        `<div style="display:grid;grid-template-columns:${inst ? '1.3fr 1fr .8fr auto' : '1.3fr 1fr auto'};gap:6px;align-items:end;margin-top:8px;">
          <div class="field" style="min-width:0;"><label>Evaporadora ${i + 1}</label><select data-evap-field="tipo" data-id="${it.id}" data-evap-id="${ev.id}">${optSel(AV_EVAP_TIPOS, ev.tipo)}</select></div>
          <div class="field" style="min-width:0;"><label>BTUs</label><input type="number" min="0" step="1000" inputmode="numeric" list="avBtusList" data-evap-field="btus" data-id="${it.id}" data-evap-id="${ev.id}" value="${ev.btus || ''}"></div>
          ${inst ? `<div class="field" style="min-width:0;"><label>Tubul. (m)</label><input type="number" min="0" step="0.5" data-evap-field="metros" data-id="${it.id}" data-evap-id="${ev.id}" value="${ev.metros || 0}"></div>` : ''}
          <button class="remove-btn" type="button" data-remove-evap="${ev.id}" data-id="${it.id}">✕</button>
        </div>`).join('');
      sistemaHtml = `<label>Condensadora (BTUs)</label><input type="number" min="0" step="1000" inputmode="numeric" list="avBtusList" data-field="condBtus" data-id="${it.id}" value="${it.condBtus || ''}">` +
        evHtml +
        `<button class="add-btn" type="button" data-add-evap="${it.id}" style="margin-top:10px;">+ Adicionar evaporadora</button>` +
        `<div class="sim-box" style="margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(37,99,235,.09);font-size:13px;">${avSimHtml(it)}</div>`;
    }
    div.innerHTML =
      `<div class="item-header"><span>Item ${idx + 1} — ${avTipoLabel(it.tipo)} · ${AV_SISTEMAS[sis]}</span><button class="remove-btn" data-remove="${it.id}">✕</button></div>` +
      `<div class="grid3">` +
      `<div class="field"><label>Tipo de serviço</label><select data-field="tipo" data-id="${it.id}">
        <option value="instalacao" ${it.tipo === 'instalacao' ? 'selected' : ''}>Instalação</option>
        <option value="manutencao" ${it.tipo === 'manutencao' ? 'selected' : ''}>Manutenção</option>
        <option value="higienizacao" ${it.tipo === 'higienizacao' ? 'selected' : ''}>Higienização</option>
      </select></div>` +
      `<div class="field"><label>Tipo de equipamento</label><select data-field="sistema" data-id="${it.id}">${optSel(AV_SISTEMAS, sis)}</select></div>` +
      `<div class="field"><label>Dificuldade de acesso</label><select data-field="dificuldade" data-id="${it.id}">
        <option value="facil" ${it.dificuldade === 'facil' ? 'selected' : ''}>Fácil — térreo / fácil acesso</option>
        <option value="medio" ${it.dificuldade === 'medio' ? 'selected' : ''}>Médio</option>
        <option value="dificil" ${it.dificuldade === 'dificil' ? 'selected' : ''}>Difícil — altura / acesso complicado</option>
      </select></div>` +
      `</div>` +
      sistemaHtml +
      (inst ?
        (multi ? '' : `<label>Distância entre unidades — metros de infra</label>
        <input type="number" min="0" step="0.5" data-field="metros" data-id="${it.id}" value="${it.metros}">`) +
        `<div class="checkbox-row"><input type="checkbox" data-field="suporte" data-id="${it.id}" ${it.suporte ? 'checked' : ''}><label>Precisa de suporte / estrutura extra${multi ? ' (condensadora)' : ''}</label></div>
        <div class="checkbox-row"><input type="checkbox" data-field="eletrica220" data-id="${it.id}" ${it.eletrica220 ? 'checked' : ''}><label>Instalação elétrica 220V</label></div>` : '') +
      (it.tipo === 'manutencao' ?
        `<label>Peça(s) a substituir — descrição (opcional)</label>
        <input type="text" placeholder="ex: capacitor, placa" data-field="pecasDesc" data-id="${it.id}" value="${esc(it.pecasDesc || '')}">
        <label>Valor da(s) peça(s) (R$)</label>
        <input type="number" min="0" step="1" data-field="pecas" data-id="${it.id}" value="${it.pecas || 0}">` : '') +
      `<label>Custo extra personalizado (opcional)</label>
      <input type="text" placeholder="ex: suporte sob medida" data-field="extraDesc" data-id="${it.id}" value="${esc(it.extraDesc || '')}">
      <input type="number" min="0" step="1" placeholder="Valor do custo extra (R$)" data-field="extraValor" data-id="${it.id}" value="${it.extraValor || 0}" style="margin-top:6px;">
      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:14px;">
        <label style="margin:0;">Máquinas iguais</label>
        <button class="remove-btn" type="button" data-qtd-menos="${it.id}" title="Tirar uma máquina deste grupo" style="width:34px;height:34px;font-size:16px;">−</button>
        <input type="number" min="1" max="999" step="1" inputmode="numeric" data-field="qtd" data-id="${it.id}" value="${avQtd(it)}" style="width:64px;text-align:center;">
        <button class="remove-btn" type="button" data-qtd-mais="${it.id}" title="Adicionar mais uma máquina igual" style="width:34px;height:34px;font-size:16px;">+</button>
        <button class="add-btn" type="button" data-qtd-mais="${it.id}" style="width:auto;flex:1;min-width:170px;margin:0;padding:9px;">+ Adicionar mais uma igual</button>
        <button class="add-btn" type="button" data-duplicar-item="${it.id}" title="Copia este grupo como item separado, pra alterar só a cópia" style="width:auto;margin:0;padding:9px;">Duplicar como item separado</button>
      </div>
      <div class="item-subtotal"><span class="subtotal-label">Subtotal do item</span><b class="subtotal-value"></b></div>`;
    container.appendChild(div);
  });
  container.insertAdjacentHTML('beforeend', '<datalist id="avBtusList">' + [7000, 9000, 12000, 18000, 24000, 30000, 36000, 48000, 60000, 76000, 96000].map(v => `<option value="${v}">`).join('') + '</datalist>');
  avCalcular();
}

function avCalcularDesconto(total) {
  const tipo = document.getElementById('avDescontoTipo').value;
  const valorCampo = parseFloat(document.getElementById('avDescontoValor').value) || 0;
  let valorDesconto = 0, percentual = 0;
  if (tipo === 'percentual') { percentual = valorCampo; valorDesconto = total * (valorCampo / 100); }
  else { valorDesconto = valorCampo; percentual = total > 0 ? (valorCampo / total) * 100 : 0; }
  if (valorDesconto > total) valorDesconto = total;
  return { tipo, percentual: Math.round(percentual * 100) / 100, valor: valorDesconto, totalComDesconto: total - valorDesconto };
}

function avCalcular() {
  const c = avCfg();
  let grandTotal = 0, maoDeObraTotal = 0, materiaisTotal = 0, pecasTotal = 0, extraTotal = 0;
  const cards = document.querySelectorAll('#avItemsContainer .item-card');
  avItems.forEach((it, idx) => {
    const r = avCalcItem(it, c);
    grandTotal += r.total; maoDeObraTotal += r.maoDeObra; materiaisTotal += r.materiais; pecasTotal += r.pecas; extraTotal += r.extra;
    const card = cards[idx];
    if (card) {
      card.querySelector('.subtotal-value').textContent = money(r.total);
      const rotulo = card.querySelector('.subtotal-label');
      if (rotulo) rotulo.textContent = r.qtd > 1 ? `Subtotal (${r.qtd} × ${money(r.unitario)})` : 'Subtotal do item';
      const sb = card.querySelector('.sim-box');
      if (sb) sb.innerHTML = avSimHtml(it);
    }
  });
  const desconto = avCalcularDesconto(grandTotal);
  document.getElementById('avTotalValue').textContent = money(grandTotal);
  let bd = `<div><span>Mão de obra</span><span>${money(maoDeObraTotal)}</span></div><div><span>Materiais</span><span>${money(materiaisTotal)}</span></div>`;
  if (pecasTotal > 0) bd += `<div><span>Peças</span><span>${money(pecasTotal)}</span></div>`;
  if (extraTotal > 0) bd += `<div><span>Extras</span><span>${money(extraTotal)}</span></div>`;
  bd += `<div><span>Itens</span><span>${avItems.reduce((t, it) => t + avQtd(it), 0)}</span></div>`;
  document.getElementById('avBreakdown').innerHTML = bd;
  const descontoBox = document.getElementById('avDescontoResumo');
  if (desconto.valor > 0) {
    descontoBox.innerHTML = `<div class="label" style="margin-top:10px;">Valor à vista (com desconto)</div><div class="value" style="font-size:26px;">${money(desconto.totalComDesconto)}</div><div style="font-size:12px;color:#dbeafe;">Desconto de ${money(desconto.valor)} (${desconto.percentual}%)</div>`;
    descontoBox.classList.remove('hidden');
  } else { descontoBox.innerHTML = ''; descontoBox.classList.add('hidden'); }
  avRascunhoAgendar();
}

function avItemDescricaoCliente(it) {
  const sis = it.sistema || 'split';
  const extraSufixo = it.extraDesc && parseFloat(it.extraValor) > 0 ? ' + ' + it.extraDesc : '';
  const baseTitulo = it.tipo === 'instalacao' ? 'Instalação de ar-condicionado' : (it.tipo === 'manutencao' ? 'Manutenção' : 'Higienização');
  const titulo = baseTitulo + (sis !== 'split' ? ' — ' + AV_SISTEMAS[sis] : '');
  let detalhe;
  if (avEhMulti(it)) {
    const evaps = it.evaps || [];
    const sim = avSimultaneidade(it);
    detalhe = `Condensadora ${avFmtBtus(it.condBtus)} BTUs + ${evaps.length} evaporadora${evaps.length === 1 ? '' : 's'}`;
    if (evaps.length) detalhe += ` (${evaps.map(ev => `${AV_EVAP_TIPOS[ev.tipo] || 'Hi-Wall'} ${avFmtBtus(ev.btus)}`).join(' + ')} BTUs)`;
    if (evaps.length && sim.cond) detalhe += ` — simultaneidade ${sim.pct}%`;
    if (it.tipo === 'instalacao') {
      const metros = evaps.reduce((t, ev) => t + (parseFloat(ev.metros) || 0), 0);
      detalhe += ` — tubulação de ${metros}m no total`;
      if (it.suporte) detalhe += ' + suporte extra';
      if (it.eletrica220) detalhe += ' + instalação elétrica 220V';
    } else if (it.tipo === 'manutencao' && it.pecasDesc) detalhe += ' — peça: ' + it.pecasDesc;
  } else {
    detalhe = `Aparelho ${avFmtBtus(it.porte)} BTUs`;
    if (it.tipo === 'instalacao') {
      detalhe += ` — tubulação de ${it.metros || 0}m`;
      if (it.suporte) detalhe += ' + suporte extra';
      if (it.eletrica220) detalhe += ' + instalação elétrica 220V';
    } else if (it.tipo === 'manutencao' && it.pecasDesc) detalhe += ' — peça: ' + it.pecasDesc;
  }
  const qtd = avQtd(it);
  return { titulo, detalhe: (qtd > 1 ? qtd + '× ' : '') + detalhe + extraSufixo };
}

let avOrcamentoNumero = null;
function avGerarNumero() {
  if (avOrcamentoNumero) return avOrcamentoNumero;
  const seq = Math.floor(Math.random() * 900) + 100;
  const d = new Date();
  const yyyy = d.getFullYear(), mm = String(d.getMonth()+1).padStart(2,'0'), dd = String(d.getDate()).padStart(2,'0');
  avOrcamentoNumero = `Orçamento nº ${yyyy}${mm}${dd}-${String(seq).padStart(3,'0')}`;
  return avOrcamentoNumero;
}

function avEmpresaRodapeHtml() {
  const emp = empresaAtual.precos.dadosEmpresa || {};
  const cnpj = esc(emp.cnpj || ''), endereco = esc(emp.endereco || ''), telefone = esc(emp.telefone || ''), email = esc(emp.email || '');
  const linha1 = esc(empresaAtual.nome_empresa) + (cnpj ? ' · CNPJ ' + cnpj : '');
  const linha2 = [endereco, telefone, email].filter(Boolean).join(' · ');
  return linha1 + (linha2 ? '<br>' + linha2 : '');
}

function avGerarDados() {
  const c = avCfg();
  let grandTotal = 0, itemsHtml = '';
  const whatsLines = [];
  avItems.forEach(it => {
    const r = avCalcItem(it, c);
    grandTotal += r.total;
    const d = avItemDescricaoCliente(it);
    itemsHtml += `<div class="proposal-item"><div class="titulo">${esc(d.titulo)}</div><div class="detalhe">${esc(d.detalhe)}</div><div class="preco">${money(r.total)}</div></div>`;
    whatsLines.push(`• ${d.titulo} (${d.detalhe}): ${money(r.total)}`);
  });
  const desconto = avCalcularDesconto(grandTotal);
  const validade = parseInt(document.getElementById('avValidadeDias').value) || 7;
  const nome = document.getElementById('avClienteNome').value.trim();
  const emitido = avEmitidoEm && !isNaN(new Date(avEmitidoEm)) ? new Date(avEmitidoEm) : new Date();
  const validadeAte = new Date(emitido.getTime() + validade * 86400000);
  const itens = avItems.map(it => { const dd = avItemDescricaoCliente(it); const v = avCalcItem(it, c).total; return { titulo: dd.titulo, detalhe: dd.detalhe, valor: money(v), valorNum: v }; });
  const footerText = `Esta proposta comercial é válida por ${validade} dias. Valores sujeitos a confirmação técnica durante a vistoria no local.`;
  const condicoesHtml = `<b>Condições comerciais</b>Pagamento combinado na confirmação do serviço. Garantia de 90 dias sobre a mão de obra executada.` + (desconto.valor > 0 ? ' O valor à vista já reflete a política de desconto vigente.' : '');
  const whatsText = `Orçamento ${empresaAtual.nome_empresa}` + (nome ? ' — ' + nome : '') + '\n\n' + whatsLines.join('\n') + '\n\nTotal: ' + money(grandTotal) + (desconto.valor > 0 ? '\nÀ vista (com desconto): ' + money(desconto.totalComDesconto) : '') + '\nVálido por ' + validade + ' dias.';
  return { itemsHtml: itemsHtml || '<div class="proposal-item"><div class="detalhe">Nenhum item adicionado ainda.</div></div>', total: grandTotal, totalFormatado: money(grandTotal), temDesconto: desconto.valor > 0, totalComDescontoFormatado: money(desconto.totalComDesconto), numero: avGerarNumero(), itens, validade, emitidoEm: emitido.toISOString(), emitidoFmt: emitido.toLocaleDateString('pt-BR'), validadeAteFmt: validadeAte.toLocaleDateString('pt-BR'), descontoFormatado: money(desconto.valor), descontoPercentual: desconto.percentual, condicoesHtml, empresaHtml: avEmpresaRodapeHtml(), footerText, whatsText, nome };
}

function avMontarProposta() {
  const d = avGerarDados();
  document.getElementById('avProposalNumero').textContent = d.numero;
  document.getElementById('avProposalItems').innerHTML = d.itemsHtml;
  document.getElementById('avProposalTotal').textContent = d.totalFormatado;
  document.getElementById('avProposalCondicoes').innerHTML = d.condicoesHtml;
  document.getElementById('avProposalFooter').textContent = d.footerText;
  const descontoEl = document.getElementById('avProposalTotalDesconto');
  if (d.temDesconto) { document.getElementById('avProposalTotalComDesconto').textContent = d.totalComDescontoFormatado; descontoEl.classList.remove('hidden'); }
  else { descontoEl.classList.add('hidden'); }
}

function avBuildStandaloneHTML(d) {
  const emp = empresaAtual.precos.dadosEmpresa || {};
  const numeroCurto = String(d.numero || '').replace(/^Orçamento nº\s*/i, '');
  const contatos = [emp.telefone, emp.email].filter(Boolean).map(esc).join(' &nbsp;·&nbsp; ');
  const linhasEmp = [emp.cnpj ? 'CNPJ ' + esc(emp.cnpj) : '', emp.endereco ? esc(emp.endereco) : '', contatos].filter(Boolean).map(l => `<div>${l}</div>`).join('');
  const linhas = d.itens.length
    ? d.itens.map((it, i) => `<tr><td class="c-n">${i + 1}</td><td class="c-d"><div class="t">${esc(it.titulo)}</div><div class="s">${esc(it.detalhe)}</div></td><td class="c-v">${esc(it.valor)}</td></tr>`).join('')
    : '<tr><td colspan="3" class="vazio">Nenhum item adicionado.</td></tr>';
  const pct = String(d.descontoPercentual).replace('.', ',');
  const totais = d.temDesconto
    ? `<tr><td>Valor total dos serviços</td><td>${d.totalFormatado}</td></tr>
       <tr class="desc"><td>Desconto à vista (${pct}%)</td><td>− ${d.descontoFormatado}</td></tr>
       <tr class="final"><td>Total à vista</td><td>${d.totalComDescontoFormatado}</td></tr>`
    : `<tr class="final"><td>Total</td><td>${d.totalFormatado}</td></tr>`;
  const tituloDoc = `Orçamento ${numeroCurto}${d.nome ? ' — ' + d.nome : ''}`;
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(tituloDoc)}</title><style>
  @page{size:A4;margin:14mm 14mm 16mm;}
  *{box-sizing:border-box;}
  html{-webkit-print-color-adjust:exact;print-color-adjust:exact;}
  body{margin:0;background:#e2e8f0;padding:20px 12px 40px;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:1.5;}
  .page{width:210mm;max-width:100%;margin:0 auto;background:#fff;padding:16mm 15mm 12mm;box-shadow:0 4px 24px rgba(15,23,42,.12);}
  .head{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;}
  .emp .nome{font-size:22px;font-weight:800;letter-spacing:-.3px;color:#0f172a;margin-bottom:4px;}
  .emp div{font-size:11.5px;color:#64748b;}
  .doc{text-align:right;flex-shrink:0;}
  .doc .tag{display:inline-block;background:#1d4ed8;color:#fff;font-size:10.5px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;padding:5px 11px;border-radius:4px;}
  .doc .num{font-size:17px;font-weight:800;margin-top:8px;color:#0f172a;}
  .barra{height:3px;background:linear-gradient(90deg,#1d4ed8,#f59e0b);border-radius:2px;margin:16px 0 18px;}
  .info{display:grid;grid-template-columns:2fr 1fr 1fr;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden;margin-bottom:22px;}
  .info>div{padding:10px 14px;border-right:1px solid #e2e8f0;background:#f8fafc;}
  .info>div:last-child{border-right:none;}
  .info .k{font-size:9.5px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#64748b;}
  .info .v{font-size:14px;font-weight:700;margin-top:2px;word-break:break-word;}
  h2{font-size:10.5px;font-weight:800;letter-spacing:1.3px;text-transform:uppercase;color:#1d4ed8;margin:0 0 8px;}
  table.itens{width:100%;border-collapse:collapse;}
  table.itens thead{display:table-header-group;}
  table.itens th{background:#0f172a;color:#fff;font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;padding:9px 12px;text-align:left;}
  table.itens th.c-v{text-align:right;}
  table.itens td{padding:12px;border-bottom:1px solid #e2e8f0;vertical-align:top;}
  table.itens tr{break-inside:avoid;page-break-inside:avoid;}
  .c-n{width:34px;color:#94a3b8;font-weight:700;}
  .c-d .t{font-weight:700;font-size:13.5px;}
  .c-d .s{color:#64748b;font-size:12px;margin-top:2px;}
  .c-v{width:130px;text-align:right;font-weight:700;white-space:nowrap;font-variant-numeric:tabular-nums;}
  .vazio{text-align:center;color:#94a3b8;padding:20px !important;}
  .totais{display:flex;justify-content:flex-end;margin-top:14px;break-inside:avoid;page-break-inside:avoid;}
  .totais table{width:300px;border-collapse:collapse;}
  .totais td{padding:7px 12px;font-size:13px;color:#475569;}
  .totais td:last-child{text-align:right;font-weight:700;color:#0f172a;font-variant-numeric:tabular-nums;white-space:nowrap;}
  .totais tr.desc td{color:#166534;}
  .totais tr.desc td:last-child{color:#166534;}
  .totais tr.final td{background:#0f172a;color:#fff;font-size:15px;font-weight:800;padding:12px;}
  .totais tr.final td:last-child{color:#f59e0b;font-size:18px;}
  .totais tr.final td:first-child{border-radius:8px 0 0 8px;}
  .totais tr.final td:last-child{border-radius:0 8px 8px 0;}
  .cond{margin-top:24px;break-inside:avoid;page-break-inside:avoid;}
  .cond ul{margin:0;padding:12px 16px 12px 30px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-size:12px;color:#475569;}
  .cond li{margin:3px 0;}
  .cond li b{color:#0f172a;}
  .aceite{margin-top:34px;display:grid;grid-template-columns:1fr 1fr;gap:36px;break-inside:avoid;page-break-inside:avoid;}
  .aceite .lin{border-top:1px solid #0f172a;padding-top:6px;font-size:11.5px;color:#475569;text-align:center;min-height:46px;}
  .aceite .lin b{display:block;color:#0f172a;font-size:12px;}
  .rodape{margin-top:28px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:10.5px;color:#94a3b8;text-align:center;line-height:1.6;}
  .rodape b{color:#64748b;}
  .no-print{max-width:210mm;margin:16px auto 0;}
  .print-btn{width:100%;padding:14px;border-radius:10px;border:none;background:#1d4ed8;color:#fff;font-size:15px;font-weight:700;cursor:pointer;}
  .dica{text-align:center;font-size:12px;color:#64748b;margin-top:8px;}
  @media (max-width:640px){
    .page{padding:20px 16px;}
    .head{flex-direction:column;}
    .doc{text-align:left;}
    .info{grid-template-columns:1fr;}
    .info>div{border-right:none;border-bottom:1px solid #e2e8f0;}
    .info>div:last-child{border-bottom:none;}
    .c-v{width:96px;}
    .aceite{grid-template-columns:1fr;gap:28px;}
  }
  @media print{
    body{background:#fff;padding:0;font-size:12.5px;}
    .page{width:auto;max-width:none;margin:0;padding:0;box-shadow:none;}
    .no-print{display:none !important;}
    .head{display:flex;flex-direction:row;}
    .doc{text-align:right;}
    .info{grid-template-columns:2fr 1fr 1fr;}
    .info>div{border-right:1px solid #e2e8f0;border-bottom:none;}
    .info>div:last-child{border-right:none;}
    .aceite{grid-template-columns:1fr 1fr;gap:36px;}
  }
  </style></head><body>
  <div class="page">
    <div class="head">
      <div class="emp"><div class="nome">${esc(empresaAtual.nome_empresa)}</div>${linhasEmp}</div>
      <div class="doc"><div class="tag">Proposta comercial</div><div class="num">Nº ${esc(numeroCurto)}</div></div>
    </div>
    <div class="barra"></div>
    <div class="info">
      <div><div class="k">Cliente</div><div class="v">${d.nome ? esc(d.nome) : '—'}</div></div>
      <div><div class="k">Emissão</div><div class="v">${esc(d.emitidoFmt)}</div></div>
      <div><div class="k">Válida até</div><div class="v">${esc(d.validadeAteFmt)}</div></div>
    </div>
    <h2>Serviços</h2>
    <table class="itens">
      <thead><tr><th class="c-n">#</th><th>Descrição</th><th class="c-v">Valor</th></tr></thead>
      <tbody>${linhas}</tbody>
    </table>
    <div class="totais"><table>${totais}</table></div>
    <div class="cond">
      <h2>Condições comerciais</h2>
      <ul>
        <li><b>Pagamento:</b> combinado na confirmação do serviço.</li>
        <li><b>Garantia:</b> 90 dias sobre a mão de obra executada.</li>
        <li><b>Validade:</b> esta proposta é válida por ${esc(d.validade)} dias, até ${esc(d.validadeAteFmt)}.</li>
        <li><b>Vistoria:</b> valores sujeitos a confirmação técnica durante a vistoria no local.</li>
        ${d.temDesconto ? '<li><b>Desconto:</b> o valor à vista já reflete a política de desconto vigente.</li>' : ''}
      </ul>
    </div>
    <div class="aceite">
      <div class="lin"><b>${d.nome ? esc(d.nome) : 'Cliente'}</b>De acordo — data: ____/____/______</div>
      <div class="lin"><b>${esc(empresaAtual.nome_empresa)}</b>Responsável</div>
    </div>
    <div class="rodape"><b>${esc(empresaAtual.nome_empresa)}</b>${[emp.telefone, emp.email].filter(Boolean).length ? ' · ' + [emp.telefone, emp.email].filter(Boolean).map(esc).join(' · ') : ''}<br>Documento gerado em ${esc(new Date().toLocaleDateString('pt-BR'))} · feito no Cosmos Clima by Estelar</div>
  </div>
  <div class="no-print"><button class="print-btn" onclick="window.print()">Salvar / imprimir PDF</button><div class="dica">Na janela de impressão, escolha "Salvar como PDF".</div></div>
  </body></html>`;
}

function avDadosParaSalvar(d) {
  return {
    items: avItems,
    numero: d.numero,
    emitidoEm: d.emitidoEm,
    itensCalc: d.itens.map(i => ({ titulo: i.titulo, detalhe: i.detalhe, valor: i.valorNum })),
    validadeDias: document.getElementById('avValidadeDias').value,
    desconto: { tipo: document.getElementById('avDescontoTipo').value, valor: document.getElementById('avDescontoValor').value }
  };
}

function avItensParaOS() {
  const cfg = construirConfigEstruturado(empresaAtual.precos.config);
  return avItems.map(it => {
    const dd = avItemDescricaoCliente(it);
    return { titulo: dd.titulo, detalhe: dd.detalhe, valor: avCalcItem(it, cfg).total };
  });
}

// Abre um orçamento já salvo na calculadora pra editar/acrescentar itens.
async function orcEditar(orcamentoId, clienteId) {
  const { data: orc, error } = await supabaseClient.from('orcamentos').select('*').eq('id', orcamentoId).single();
  if (error || !orc) { mostrarToast('Não foi possível carregar o orçamento.', 'erro'); return; }
  const { data: os } = await supabaseClient.from('ordens_servico').select('id,status,pago').eq('orcamento_id', orcamentoId).maybeSingle();
  if (os && os.status === 'concluida') {
    mostrarToast('A OS deste orçamento já foi concluída — não dá mais pra editar.', 'erro');
    return;
  }
  const dados = orc.dados || {};
  ativarTab('avulso');
  document.getElementById('conteudo').dataset.abaAtual = 'avulso';
  renderAvulso({ semRascunho: true }); // reinicia a calculadora (e zera avEdicao); edição não usa o rascunho do orçamento novo

  avItems = (dados.items || []).map(it => Object.assign(novoItemAvulso(), it, { id: avNextId++ }));
  avItems.forEach(it => { it.evaps = (it.evaps || []).map(ev => Object.assign({}, ev, { id: avNextId++ })); });
  if (!avItems.length) avItems = [novoItemAvulso()];
  avOrcamentoNumero = dados.numero || null;
  avEmitidoEm = dados.emitidoEm || orc.created_at || null;
  avOrcamentoSalvoId = orc.id;
  avEdicao = { id: orc.id, clienteId: orc.cliente_id || clienteId, nome: orc.nome_cliente || '', osId: os ? os.id : null, pago: !!(os && os.pago) };
  document.getElementById('avValidadeDias').value = dados.validadeDias || 7;
  if (dados.desconto) {
    document.getElementById('avDescontoTipo').value = dados.desconto.tipo || 'percentual';
    document.getElementById('avDescontoValor').value = dados.desconto.valor || 0;
  }
  avRenderItems();

  // Os itens são recalculados com a tabela de preços atual — avisa se isso muda o total original.
  const cfg = avCfg();
  const totalAtual = avItems.reduce((t, it) => t + avCalcItem(it, cfg).total, 0);
  const mudou = Math.abs(totalAtual - (orc.valor_total || 0)) > 0.01;
  const banner = document.getElementById('avEdicaoBanner');
  banner.innerHTML = `<b>Editando ${esc(dados.numero || 'orçamento')}</b>` + (orc.nome_cliente ? ' · ' + esc(orc.nome_cliente) : '') +
    `<div class="note" style="margin-top:6px;">Altere, remova ou acrescente itens e depois toque em "Gerar orçamento para o cliente" pra salvar as alterações.` +
    (os ? ' A Ordem de Serviço vinculada será atualizada junto.' : '') + '</div>' +
    (mudou ? `<div class="note" style="margin-top:6px; color:var(--erro);">Atenção: sua tabela de preços mudou desde que este orçamento foi salvo. O total era ${money(orc.valor_total || 0)} e, com os preços atuais, está em ${money(totalAtual)}. Ao salvar, vale o valor atual.</div>` : '') +
    '<div class="voltar-link" id="avCancelarEdicaoBtn" style="margin-top:8px;">Cancelar edição</div>';
  banner.classList.remove('hidden');
  document.getElementById('avCancelarEdicaoBtn').addEventListener('click', () => irParaFichaCliente(avEdicao ? avEdicao.clienteId : clienteId));
  window.scrollTo(0, 0);
}

async function avAtualizarOrcamento() {
  const msg = document.getElementById('avSalvarMsg');
  if (!avEdicao) return;
  const d = avGerarDados();
  if (!avItems.length) { msg.className = 'msg erro'; msg.textContent = 'Adicione pelo menos um item ao orçamento.'; return; }

  if (avEdicao.osId) {
    if (avEdicao.pago && !(await confirmarAcao('A OS deste orçamento já está marcada como paga. Alterar o orçamento muda o valor dela. Continuar?', { titulo: 'OS já paga', textoConfirmar: 'Continuar', perigo: false }))) return;
    const { data: osAtual } = await supabaseClient.from('ordens_servico').select('dados,status').eq('id', avEdicao.osId).single();
    if (osAtual && osAtual.status === 'concluida') { msg.className = 'msg erro'; msg.textContent = 'A OS já foi concluída — este orçamento não pode mais ser editado.'; return; }
    const novoDadosOS = Object.assign({}, (osAtual && osAtual.dados) || {}, { items: avItensParaOS() });
    // .neq garante que, se a OS for concluída entre a conferência e o salvamento, nada é alterado
    const { data: osAtualizada, error: erroOS } = await supabaseClient.from('ordens_servico')
      .update({ valor: d.total, dados: novoDadosOS })
      .eq('id', avEdicao.osId).neq('status', 'concluida').select('id');
    if (erroOS) { msg.className = 'msg erro'; msg.textContent = 'Erro ao atualizar a OS vinculada. Nada foi alterado no orçamento.'; return; }
    if (!osAtualizada || !osAtualizada.length) { msg.className = 'msg erro'; msg.textContent = 'A OS já foi concluída — este orçamento não pode mais ser editado.'; return; }
  }

  const { data, error } = await supabaseClient.from('orcamentos')
    .update({ dados: avDadosParaSalvar(d), valor_total: d.total, nome_cliente: document.getElementById('avClienteNome').value.trim() })
    .eq('id', avEdicao.id).select('id');
  if (error || !data || !data.length) {
    msg.className = 'msg erro';
    msg.textContent = 'Erro ao salvar as alterações. Toque em salvar de novo.' + (avEdicao.osId ? ' (a OS já foi atualizada; ao repetir fica tudo certo)' : '');
    return;
  }
  msg.className = 'msg ok';
  msg.textContent = avEdicao.osId ? 'Alterações salvas — orçamento e Ordem de Serviço atualizados!' : 'Alterações salvas!';
  mostrarToast('Orçamento atualizado.', 'ok');
}

async function avSalvarOrcamento() {
  if (avEdicao) return avAtualizarOrcamento();
  const clienteId = document.getElementById('avClienteSelect').value;
  const msg = document.getElementById('avSalvarMsg');
  if (!clienteId) {
    msg.className = 'msg erro';
    msg.textContent = 'Selecione um cliente cadastrado (aba Clientes) pra salvar o orçamento.';
    marcarCampoInvalido(document.getElementById('avClienteSelect'));
    return;
  }
  const d = avGerarDados();
  const { data, error } = await supabaseClient.from('orcamentos').insert({
    empresa_id: empresaAtual.id,
    cliente_id: clienteId,
    tipo: 'avulso',
    nome_cliente: document.getElementById('avClienteNome').value.trim(),
    dados: avDadosParaSalvar(d),
    valor_total: d.total
  }).select().single();
  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar orçamento.'; return; }
  avOrcamentoSalvoId = data.id;
  avRascunhoLimpar();
  msg.className = 'msg ok';
  msg.textContent = 'Orçamento salvo no histórico do cliente!';
  avancarTour('orcamento');
  document.getElementById('avAgendarBox').classList.remove('hidden');
}

function avMarcarPrecosNaoSalvos() {
  avPrecosNaoSalvos = true;
  const status = document.getElementById('avPrecosStatus');
  if (status) status.textContent = 'Alterações não salvas — toque em "Salvar preços" para gravar.';
}

// Só grava quando o usuário toca em "Salvar preços" (nada é salvo ao digitar).
async function avSalvarConfig() {
  const c = avCfg()._raw;
  const dadosEmpresa = empresaAtual.precos.dadosEmpresa || {};
  if (!navigator.onLine) { mostrarToast('Sem internet — os valores não foram salvos. Toque em "Salvar preços" de novo com conexão.', 'erro'); return; }
  const precosAnteriores = empresaAtual.precos;
  // Preserva as outras chaves de precos (ex.: pmoc do contrato), como já faz o ctSalvarConfig.
  const novosPrecos = Object.assign({}, empresaAtual.precos, { config: c, dadosEmpresa });
  const { error } = await supabaseClient.from('empresas').update({ precos: novosPrecos }).eq('id', empresaAtual.id);
  if (error) { mostrarToast('Erro ao salvar os valores. Tente novamente.', 'erro'); empresaAtual.precos = precosAnteriores; return; }
  empresaAtual.precos = novosPrecos;
  avPrecosNaoSalvos = false;
  const status = document.getElementById('avPrecosStatus');
  if (status) status.textContent = 'Preços salvos.';
  mostrarToast('Preços salvos.', 'ok');
}

function ligarEventosAvulso() {
  document.getElementById('avAddItemBtn').addEventListener('click', () => { avItems.push(novoItemAvulso()); avRenderItems(); });

  document.getElementById('avItemsContainer').addEventListener('input', (e) => {
    const id = parseInt(e.target.getAttribute('data-id'));
    const field = e.target.getAttribute('data-field');
    const evapField = e.target.getAttribute('data-evap-field');
    if (!id || (!field && !evapField)) return;
    const it = avItems.find(i => i.id === id);
    if (!it) return;
    if (evapField) {
      const ev = (it.evaps || []).find(x => x.id === parseInt(e.target.getAttribute('data-evap-id')));
      if (!ev) return;
      ev[evapField] = evapField === 'tipo' ? e.target.value : (parseFloat(e.target.value) || 0);
      avCalcular();
      return;
    }
    if (field === 'suporte' || field === 'eletrica220') it[field] = e.target.checked;
    else if (field === 'qtd') it.qtd = Math.min(999, Math.max(1, parseInt(e.target.value) || 1));
    else if (field === 'metros' || field === 'pecas' || field === 'extraValor' || field === 'condBtus') it[field] = parseFloat(e.target.value) || 0;
    else it[field] = e.target.value;
    if (field === 'sistema') { avAplicarSistema(it); avRenderItems(); }
    else if (field === 'tipo') avRenderItems();
    else avCalcular();
  });

  document.getElementById('avItemsContainer').addEventListener('click', (e) => {
    const id = e.target.getAttribute('data-remove');
    if (id) { avItems = avItems.filter(i => i.id !== parseInt(id)); avRenderItems(); return; }
    const qtdMais = e.target.getAttribute('data-qtd-mais');
    if (qtdMais) { const it = avItems.find(i => i.id === parseInt(qtdMais)); if (it) { it.qtd = avQtd(it) + 1; avRenderItems(); } return; }
    const qtdMenos = e.target.getAttribute('data-qtd-menos');
    if (qtdMenos) { const it = avItems.find(i => i.id === parseInt(qtdMenos)); if (it) { it.qtd = Math.max(1, avQtd(it) - 1); avRenderItems(); } return; }
    const duplicar = e.target.getAttribute('data-duplicar-item');
    if (duplicar) {
      const idx = avItems.findIndex(i => i.id === parseInt(duplicar));
      if (idx >= 0) {
        // Cópia profunda com ids novos: editar a cópia não altera o item original.
        const copia = JSON.parse(JSON.stringify(avItems[idx]));
        copia.id = avNextId++;
        copia.evaps = (copia.evaps || []).map(ev => Object.assign({}, ev, { id: avNextId++ }));
        avItems.splice(idx + 1, 0, copia);
        avRenderItems();
      }
      return;
    }
    const addEv = e.target.getAttribute('data-add-evap');
    if (addEv) {
      const it = avItems.find(i => i.id === parseInt(addEv));
      if (it) { it.evaps = it.evaps || []; it.evaps.push(avNovaEvap(it.sistema === 'vrf' ? 24000 : 9000)); avRenderItems(); }
      return;
    }
    const rmEv = e.target.getAttribute('data-remove-evap');
    if (rmEv) {
      const it = avItems.find(i => i.id === parseInt(e.target.getAttribute('data-id')));
      if (it) { it.evaps = (it.evaps || []).filter(x => x.id !== parseInt(rmEv)); avRenderItems(); }
    }
  });

  // Só os campos da tabela de preços marcam alteração pendente (o desconto à vista, que
  // também fica num .price-grid, não é configuração de preço e não deve gravar nada).
  Object.keys(VALORES_PADRAO).forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', () => { avCalcular(); avMarcarPrecosNaoSalvos(); });
  });
  document.getElementById('avSalvarPrecosBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, avSalvarConfig));
  document.getElementById('restaurarPadraoBtn').addEventListener('click', () => {
    Object.keys(VALORES_PADRAO).forEach(id => { document.getElementById(id).value = VALORES_PADRAO[id]; });
    avCalcular(); avMarcarPrecosNaoSalvos();
    mostrarToast('Valores padrão preenchidos — toque em "Salvar preços" para gravar.', 'ok');
  });

  document.getElementById('avDescontoTipo').addEventListener('input', avCalcular);
  document.getElementById('avDescontoValor').addEventListener('input', avCalcular);

  document.getElementById('avGerarClienteBtn').addEventListener('click', async () => {
    if (!avEdicao) { avOrcamentoSalvoId = null; avOrcamentoNumero = null; }
    const { data: clientes } = await supabaseClient.from('clientes').select('id,nome').eq('empresa_id', empresaAtual.id).order('nome');
    avClientesCache = clientes || [];
    const select = document.getElementById('avClienteSelect');
    select.innerHTML = '<option value="">— selecionar cliente —</option>' + avClientesCache.map(c => `<option value="${c.id}">${esc(c.nome)}</option>`).join('');
    document.getElementById('avSalvarMsg').textContent = '';
    document.getElementById('avAgendarBox').classList.add('hidden');
    select.disabled = false;
    const salvarBtn = document.getElementById('avSalvarOrcamentoBtn');
    const voltarClienteBtn = document.getElementById('avVoltarClienteBtn');
    if (avEdicao) {
      select.value = avEdicao.clienteId; // cliente do orçamento não muda na edição
      select.disabled = true;
      if (avEdicao.nome) document.getElementById('avClienteNome').value = avEdicao.nome;
      else { const cSel = avClientesCache.find(c => c.id === avEdicao.clienteId); if (cSel) document.getElementById('avClienteNome').value = cSel.nome; }
      salvarBtn.textContent = 'Salvar alterações do orçamento';
      voltarClienteBtn.classList.remove('hidden');
    } else {
      if (avClienteSelecionadoId && avClientesCache.some(c => c.id === avClienteSelecionadoId)) {
        select.value = avClienteSelecionadoId;
      } else if (avClienteSelecionadoId) {
        avClienteSelecionadoId = ''; // cliente do rascunho não existe mais: mantém só o nome exibido
      }
      salvarBtn.textContent = 'Salvar orçamento no histórico do cliente';
      voltarClienteBtn.classList.add('hidden');
    }
    avMontarProposta();
    document.getElementById('avEditor').classList.add('hidden');
    document.getElementById('avClientView').classList.remove('hidden');
  });
  document.getElementById('avClienteSelect').addEventListener('change', (e) => {
    const c = avClientesCache.find(c => c.id === e.target.value);
    if (!avEdicao) avClienteSelecionadoId = e.target.value || '';
    if (c) document.getElementById('avClienteNome').value = c.nome;
    avMontarProposta();
    avRascunhoAgendar();
  });
  document.getElementById('avSalvarOrcamentoBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, avSalvarOrcamento));
  document.getElementById('avIrParaOSBtn').addEventListener('click', () => {
    if (!avOrcamentoSalvoId) return;
    osAbrirComContexto({ orcamentoId: avOrcamentoSalvoId });
  });
  document.getElementById('avVoltarClienteBtn').addEventListener('click', () => { if (avEdicao) irParaFichaCliente(avEdicao.clienteId); });
  document.getElementById('avVoltarBtn').addEventListener('click', () => {
    document.getElementById('avClientView').classList.add('hidden');
    document.getElementById('avEditor').classList.remove('hidden');
  });
  document.getElementById('avClienteNome').addEventListener('input', () => { avMontarProposta(); avRascunhoAgendar(); });
  document.getElementById('avValidadeDias').addEventListener('input', () => { avMontarProposta(); avRascunhoAgendar(); });
  document.getElementById('avNovaAbaBtn').addEventListener('click', () => {
    const d = avGerarDados();
    const html = avBuildStandaloneHTML(d);
    const blob = new Blob([html], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank');
    if (!win) mostrarToast('O navegador bloqueou a nova aba. Permita pop-ups para este site e tente novamente.', 'erro');
  });
  document.getElementById('avWhatsappBtn').addEventListener('click', () => {
    const ta = document.getElementById('avWhatsappText');
    ta.value = avGerarDados().whatsText;
    ta.classList.remove('hidden');
    ta.select();
    try { navigator.clipboard.writeText(ta.value); } catch (e) { try { document.execCommand('copy'); } catch (e2) {} }
  });
}

/* ===================== CONTRATO DE MANUTENÇÃO (PMOC) ===================== */

const CT_VALORES_PADRAO = { pBaseSplit: 90, pBaseCassete: 110, pBasePisoTeto: 110, pBaseMulti: 90, pBaseVrf: 150, pPorte: 40, mAcessoMedio: 1.25, mAcessoDificil: 1.75, mCondRegular: 1.15, mCondRuim: 1.4, pKm: 2.5, pTaxaVisita: 0 };
const CT_TIPOS = [{ id: 'split', label: 'Split Hi-Wall' }, { id: 'cassete', label: 'Cassete' }, { id: 'pisoteto', label: 'Piso Teto' }, { id: 'multi', label: 'Multi-Split (por evap.)' }, { id: 'vrf', label: 'VRF (por evap.)' }];
const CT_PORTES = ['9k', '12k', '18k', '24k', '30k', '36k+'];
const CT_ACESSOS = [{ id: 'facil', label: 'Fácil' }, { id: 'medio', label: 'Médio' }, { id: 'dificil', label: 'Difícil' }];
const CT_CONDICOES = [{ id: 'bom', label: 'Bom' }, { id: 'regular', label: 'Regular' }, { id: 'ruim', label: 'Ruim' }];

let ctEquipamentos = [];
let ctContadorId = 0;
let ctClientesCache = [];
let ctContratoSalvoId = null;
let ctPrecosNaoSalvos = false; // preços do contrato editados e ainda não gravados

function ctNovoEquip(dados) {
  ctContadorId++;
  const eq = Object.assign({ id: ctContadorId, tipo: 'split', porte: '9k', qtd: 1, acesso: 'facil', condicao: 'bom' }, dados || {});
  if ((eq.tipo === 'multi' || eq.tipo === 'vrf') && !eq.evaps) eq.evaps = [{ porte: '9k', qtd: 1 }];
  return eq;
}

function ctCfg() {
  const ids = Object.keys(CT_VALORES_PADRAO);
  const c = {};
  ids.forEach(id => { c[id] = parseFloat(document.getElementById(id).value) || 0; });
  return c;
}

function ctPrecoBase(tipo, c) {
  const map = { split: 'pBaseSplit', cassete: 'pBaseCassete', pisoteto: 'pBasePisoTeto', multi: 'pBaseMulti', vrf: 'pBaseVrf' };
  return c[map[tipo]] || 0;
}

function ctPrecoPorte(porte, c) {
  const idx = CT_PORTES.indexOf(porte);
  return idx >= 2 ? (c.pPorte || 0) * (idx - 1) : 0;
}

function ctCalcularItem(eq, c) {
  const mAcesso = eq.acesso === 'medio' ? c.mAcessoMedio : (eq.acesso === 'dificil' ? c.mAcessoDificil : 1);
  const mCondicao = eq.condicao === 'regular' ? c.mCondRegular : (eq.condicao === 'ruim' ? c.mCondRuim : 1);
  const taxaVisita = c.pTaxaVisita || 0;
  if (eq.tipo === 'multi' || eq.tipo === 'vrf') {
    const base = ctPrecoBase(eq.tipo, c);
    let soma = 0;
    (eq.evaps || []).forEach(ev => { soma += (base + ctPrecoPorte(ev.porte, c)) * (parseInt(ev.qtd) || 1); });
    return (soma * mAcesso * mCondicao) + taxaVisita;
  }
  let preco = ctPrecoBase(eq.tipo, c) + ctPrecoPorte(eq.porte, c);
  preco *= mAcesso * mCondicao;
  preco += taxaVisita;
  return preco * eq.qtd;
}

function ctBtuDoPorte(porte) {
  return { '9k': 9000, '12k': 12000, '18k': 18000, '24k': 24000, '30k': 30000, '36k+': 36000 }[porte] || 0;
}

function ctCargaTermicaTotal() {
  let btu = 0, temPortePlus = false;
  ctEquipamentos.forEach(e => {
    if (e.tipo === 'multi' || e.tipo === 'vrf') {
      (e.evaps || []).forEach(ev => { btu += ctBtuDoPorte(ev.porte) * (parseInt(ev.qtd) || 1); if (ev.porte === '36k+') temPortePlus = true; });
    } else {
      btu += ctBtuDoPorte(e.porte) * (parseInt(e.qtd) || 1);
      if (e.porte === '36k+') temPortePlus = true;
    }
  });
  return { btu, tr: btu / 12000, temPortePlus };
}

function ctVisitasPorAno() {
  const v = document.getElementById('ctFreqPreset').value;
  if (v === 'custom') return Math.max(1, parseInt(document.getElementById('ctFreqCustom').value) || 1);
  return parseInt(v);
}

function renderContrato() {
  ctPrecosNaoSalvos = false;
  ctEquipamentos = [ctNovoEquip()];
  const conf = Object.assign({}, CT_VALORES_PADRAO, (empresaAtual.precos.pmoc || {}));

  document.getElementById("conteudo").innerHTML = `
    <div id="ctEditor">
      <div class="card">
        <h3>Cliente</h3>
        <div class="field"><label>Cliente cadastrado</label>
        <select id="ctClienteSelect"><option value="">— selecionar cliente —</option></select></div>
        <div class="grid2">
          <div class="field"><label>Tipo de local</label>
          <select id="ctClienteTipo">
            <option>Empresa / Escritório</option><option>Hotel / Pousada</option><option>Mercado / Varejo</option>
            <option>Clínica / Consultório</option><option>Indústria</option><option>Condomínio</option><option>Outro</option>
          </select></div>
          <div class="field"><label>CNPJ / CPF</label><input type="text" id="ctClienteCnpj" placeholder="00.000.000/0000-00"></div>
          <div class="field"><label>Nome do responsável</label><input type="text" id="ctClienteResponsavel" placeholder="Quem está fechando o contrato"></div>
          <div class="field"><label>Contato (WhatsApp)</label><input type="text" id="ctClienteContato" placeholder="(18) 9...."></div>
          <div class="field"><label>Endereço / Cidade</label><input type="text" id="ctClienteEndereco" placeholder="Bairro, cidade"></div>
        </div>
      </div>

      <div class="card">
        <h3>Equipamentos</h3>
        <p class="note" style="margin-top:-6px;">Adicione cada aparelho ou grupo de aparelhos iguais do contrato.</p>
        <div id="ctListaEquip"></div>
        <button class="add-btn" id="ctAddEquipBtn">+ Adicionar equipamento</button>
      </div>

      <div class="card">
        <h3>Deslocamento e frequência</h3>
        <div class="grid2">
          <div class="field"><label>Distância até o local (km, ida)</label>
          <input type="number" id="ctDistanciaKm" value="0" min="0"></div>
          <div class="field"><label>Visitas por ano</label>
          <select id="ctFreqPreset">
            <option value="12">Mensal (12x/ano)</option><option value="4">Trimestral (4x/ano)</option>
            <option value="2">Semestral (2x/ano)</option><option value="1">Anual (1x/ano)</option>
            <option value="custom">Personalizado</option>
          </select></div>
        </div>
        <div class="field hidden" id="ctFreqCustomWrap">
          <label>Número de visitas por ano (personalizado)</label>
          <input type="number" id="ctFreqCustom" value="6" min="1">
        </div>
      </div>

      <div class="card">
        <details>
          <summary>Ajustar tabela de preços (valores médios editáveis)</summary>
          <div class="note">Preço base = por visita, por equipamento. Ajuste aqui e o cálculo já atualiza, mas os preços só são gravados ao tocar em "Salvar preços".</div>
          <div class="price-grid">
            <span>Base Split (R$)</span><input type="number" id="pBaseSplit" value="${conf.pBaseSplit}">
            <span>Base Cassete (R$)</span><input type="number" id="pBaseCassete" value="${conf.pBaseCassete}">
            <span>Base Piso Teto (R$)</span><input type="number" id="pBasePisoTeto" value="${conf.pBasePisoTeto}">
            <span>Base Multi-Split (R$/evap.)</span><input type="number" id="pBaseMulti" value="${conf.pBaseMulti}">
            <span>Base VRF (R$/evap.)</span><input type="number" id="pBaseVrf" value="${conf.pBaseVrf}">
            <span>Adicional por porte 18k+ (R$)</span><input type="number" id="pPorte" value="${conf.pPorte}">
            <span>Mult. acesso médio</span><input type="number" step="0.05" id="mAcessoMedio" value="${conf.mAcessoMedio}">
            <span>Mult. acesso difícil</span><input type="number" step="0.05" id="mAcessoDificil" value="${conf.mAcessoDificil}">
            <span>Mult. condição regular</span><input type="number" step="0.05" id="mCondRegular" value="${conf.mCondRegular}">
            <span>Mult. condição ruim</span><input type="number" step="0.05" id="mCondRuim" value="${conf.mCondRuim}">
            <span>R$ por km (ida e volta)</span><input type="number" step="0.5" id="pKm" value="${conf.pKm}">
            <span>Taxa fixa/visita (R$)</span><input type="number" id="pTaxaVisita" value="${conf.pTaxaVisita}">
          </div>
          <div class="note" id="ctPrecosStatus">Nenhuma alteração pendente.</div>
          <button class="btn" id="ctSalvarPrecosBtn" type="button">Salvar preços</button>
        </details>
      </div>

      <div class="result">
        <div class="label">Valor por visita</div>
        <div class="value" id="ctTotalVisita">R$ 0,00</div>
        <div class="breakdown" id="ctTotalAnual"></div>
      </div>
      <div class="card">
        <div class="note" style="margin-top:0;">Carga térmica total (uso interno, não aparece no orçamento do cliente)</div>
        <div style="font-family:'Manrope',sans-serif; font-weight:800; font-size:16px; margin-top:4px;" id="ctCargaValores">0 BTU/h · 0,0 TR</div>
        <span class="status-tag" id="ctBadge" style="margin-top:8px;"></span>
      </div>

      <button class="btn btn-secundario" id="ctVerPropostaBtn">Ver proposta para o cliente</button>
      <button class="btn" id="ctSalvarBtn">Salvar contrato no histórico do cliente</button>
      <div class="msg" id="ctSalvarMsg"></div>

      <div class="card" id="ctGerarContratoBox" style="margin-top:14px;">
        <label>Modelo de contrato</label>
        <select id="ctTipoOverride">
          <option value="auto">Automático (pela carga térmica)</option>
          <option value="pequena">Forçar: pequenas empresas (sem RT)</option>
          <option value="grande">Forçar: empresas maiores (com RT/ART)</option>
        </select>
        <button class="btn btn-ambar" id="ctGerarContratoBtn">Gerar contrato preenchido</button>
      </div>
    </div>

    <div id="ctPropostaView" class="hidden">
      <div class="proposal">
        <div class="proposal-header">
          <div class="brand">${esc(empresaAtual.nome_empresa)}</div>
          <div class="tagline">Orçamento — Contrato de manutenção</div>
        </div>
        <div class="proposal-items" id="ctPropostaItems"></div>
        <div class="proposal-total"><span class="lbl">Valor por visita</span><span class="val" id="ctPropostaTotal">R$ 0,00</span></div>
        <div class="proposal-condicoes" id="ctPropostaCondicoes"></div>
        <div class="proposal-marca">feito no Cosmos Clima <span class="marca-by">by Estelar</span></div>
      </div>
      <div class="action-row">
        <button class="btn btn-secundario" id="ctPrintBtn">Salvar / imprimir PDF</button>
        <button class="btn btn-secundario" id="ctWhatsappBtn">Texto p/ WhatsApp</button>
      </div>
      <textarea id="ctWhatsappText" class="hidden" readonly></textarea>
      <div class="voltar-link" id="ctVoltarPropostaBtn">← Voltar para edição</div>
    </div>

    <div id="ctContratoView" class="hidden">
      <div class="proposal" id="ctContratoConteudo" style="padding: 24px 20px; font-size: 13px; line-height: 1.55;"></div>
      <div class="action-row"><button class="btn btn-secundario" id="ctPrintContratoBtn">Salvar / imprimir PDF</button></div>
      <div class="voltar-link" id="ctVoltarContratoBtn">← Voltar para edição</div>
    </div>
  `;

  ligarEventosContrato();
  ctRenderEquip();

  supabaseClient.from('clientes').select('id,nome,telefone,endereco').eq('empresa_id', empresaAtual.id).order('nome').then(({ data }) => {
    ctClientesCache = data || [];
    const select = document.getElementById('ctClienteSelect');
    if (select) select.innerHTML = '<option value="">— selecionar cliente —</option>' + ctClientesCache.map(c => `<option value="${c.id}">${esc(c.nome)}</option>`).join('');
  });
}

function ctRenderEquip() {
  const el = document.getElementById('ctListaEquip');
  el.innerHTML = ctEquipamentos.map((e, i) => {
    const ehMultiplo = (e.tipo === 'multi' || e.tipo === 'vrf');
    const seletorTipo = `<select data-eq="${e.id}" data-campo="tipo">${CT_TIPOS.map(t => `<option value="${t.id}" ${e.tipo === t.id ? 'selected' : ''}>${t.label}</option>`).join('')}</select>`;
    const seletorAcesso = `<select data-eq="${e.id}" data-campo="acesso">${CT_ACESSOS.map(a => `<option value="${a.id}" ${e.acesso === a.id ? 'selected' : ''}>${a.label}</option>`).join('')}</select>`;
    const seletorCondicao = `<select data-eq="${e.id}" data-campo="condicao">${CT_CONDICOES.map(c => `<option value="${c.id}" ${e.condicao === c.id ? 'selected' : ''}>${c.label}</option>`).join('')}</select>`;

    if (ehMultiplo) {
      const evapsHtml = (e.evaps || []).map((ev, idx) => `
        <div class="price-grid" style="grid-template-columns: 1fr 64px 32px 32px; margin-top:6px;">
          <select data-eq="${e.id}" data-evap="${idx}" data-campo="porte">${CT_PORTES.map(p => `<option ${ev.porte === p ? 'selected' : ''}>${p}</option>`).join('')}</select>
          <input type="number" min="1" value="${ev.qtd}" data-eq="${e.id}" data-evap="${idx}" data-campo="qtd">
          <button class="remove-btn" type="button" data-evap-mais="${e.id}:${idx}" title="Adicionar mais uma evaporadora igual">+</button>
          <button class="remove-btn" data-remove-evap="${e.id}:${idx}">✕</button>
        </div>`).join('');
      return `
        <div class="item-card">
          <div class="item-header"><span>Item ${i + 1} — Condensadora (${ehMultiplo ? 'multi/VRF' : ''})</span><button class="remove-btn" data-remove-equip="${e.id}">✕</button></div>
          <div class="grid3">
            <div class="field"><label>Tipo</label>${seletorTipo}</div>
            <div class="field"><label>Acesso</label>${seletorAcesso}</div>
            <div class="field"><label>Condição</label>${seletorCondicao}</div>
          </div>
          <label style="margin-top:10px;">Evaporadoras nesta condensadora</label>
          ${evapsHtml}
          <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">
            <button class="add-btn" style="flex:1;min-width:150px;margin:0;padding:9px;" data-add-evap="${e.id}">+ Evaporadora</button>
            <button class="add-btn" style="flex:1;min-width:190px;margin:0;padding:9px;" data-duplicar-equip="${e.id}" title="Copia esta condensadora como item separado, pra alterar só a cópia">Duplicar como item separado</button>
          </div>
        </div>`;
    }
    return `
      <div class="item-card">
        <div class="item-header"><span>Item ${i + 1} — ${CT_TIPOS.find(t => t.id === e.tipo).label}</span><button class="remove-btn" data-remove-equip="${e.id}">✕</button></div>
        <div class="grid3">
          <div class="field"><label>Tipo</label>${seletorTipo}</div>
          <div class="field"><label>Porte</label><select data-eq="${e.id}" data-campo="porte">${CT_PORTES.map(p => `<option ${e.porte === p ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
          <div class="field"><label>Quantidade</label><div style="display:flex;gap:6px;align-items:center;">
            <button class="remove-btn" type="button" data-qtd-menos="${e.id}" title="Tirar uma máquina deste grupo" style="width:34px;height:34px;font-size:16px;flex-shrink:0;">−</button>
            <input type="number" min="1" value="${e.qtd}" data-eq="${e.id}" data-campo="qtd" style="min-width:0;text-align:center;">
            <button class="remove-btn" type="button" data-qtd-mais="${e.id}" title="Adicionar mais uma máquina igual" style="width:34px;height:34px;font-size:16px;flex-shrink:0;">+</button>
          </div></div>
          <div class="field"><label>Acesso</label>${seletorAcesso}</div>
          <div class="field"><label>Condição</label>${seletorCondicao}</div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;">
          <button class="add-btn" type="button" data-qtd-mais="${e.id}" style="flex:1;min-width:170px;margin:0;padding:9px;">+ Adicionar mais uma igual</button>
          <button class="add-btn" type="button" data-duplicar-equip="${e.id}" title="Copia este grupo como item separado, pra alterar só a cópia" style="flex:1;min-width:190px;margin:0;padding:9px;">Duplicar como item separado</button>
        </div>
      </div>`;
  }).join('');
  ctCalcular();
}

function ctCalcular() {
  const c = ctCfg();
  const totalEquip = ctEquipamentos.reduce((s, e) => s + ctCalcularItem(e, c), 0);
  const km = parseFloat(document.getElementById('ctDistanciaKm').value) || 0;
  const custoKm = km * (c.pKm || 0);
  const totalVisita = totalEquip + custoKm;
  const visitas = ctVisitasPorAno();
  const totalAnual = totalVisita * visitas;

  document.getElementById('ctTotalVisita').textContent = money(totalVisita);
  document.getElementById('ctTotalAnual').innerHTML = `<div><span>Anual estimado</span><span>${money(totalAnual)} · ${visitas}x/ano</span></div>`;

  const { btu, tr, temPortePlus } = ctCargaTermicaTotal();
  document.getElementById('ctCargaValores').textContent = `${btu.toLocaleString('pt-BR')}${temPortePlus ? '+' : ''} BTU/h · ${tr.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}${temPortePlus ? '+' : ''} TR`;
  const badge = document.getElementById('ctBadge');
  if (btu >= 60000) { badge.className = 'status-tag status-cancelado'; badge.textContent = '≥ 5 TR — exige Responsável Técnico e ART'; }
  else { badge.className = 'status-tag status-concluido'; badge.textContent = '< 5 TR — PMOC simplificado (sem RT/ART)'; }
}

function ctMarcarPrecosNaoSalvos() {
  ctPrecosNaoSalvos = true;
  const status = document.getElementById('ctPrecosStatus');
  if (status) status.textContent = 'Alterações não salvas — toque em "Salvar preços" para gravar.';
}

// Só grava quando o usuário toca em "Salvar preços" (nada é salvo ao digitar).
async function ctSalvarConfig() {
  const c = ctCfg();
  if (!navigator.onLine) { mostrarToast('Sem internet — os valores não foram salvos. Toque em "Salvar preços" de novo com conexão.', 'erro'); return; }
  const precosAnteriores = empresaAtual.precos;
  const novosPrecos = Object.assign({}, empresaAtual.precos, { pmoc: c });
  const { error } = await supabaseClient.from('empresas').update({ precos: novosPrecos }).eq('id', empresaAtual.id);
  if (error) { mostrarToast('Erro ao salvar os valores. Tente novamente.', 'erro'); empresaAtual.precos = precosAnteriores; return; }
  empresaAtual.precos = novosPrecos;
  ctPrecosNaoSalvos = false;
  const status = document.getElementById('ctPrecosStatus');
  if (status) status.textContent = 'Preços salvos.';
  mostrarToast('Preços salvos.', 'ok');
}

// Avisa ao fechar/recarregar a página com preços editados e não salvos (só se o
// editor correspondente ainda estiver na tela).
window.addEventListener('beforeunload', (e) => {
  const pendente = (avPrecosNaoSalvos && document.getElementById('avPrecosStatus')) ||
    (ctPrecosNaoSalvos && document.getElementById('ctPrecosStatus'));
  if (pendente) { e.preventDefault(); e.returnValue = ''; }
});

function ligarEventosContrato() {
  document.getElementById('ctAddEquipBtn').addEventListener('click', () => { ctEquipamentos.push(ctNovoEquip()); ctRenderEquip(); });

  document.getElementById('ctListaEquip').addEventListener('change', (e) => {
    const eqId = parseInt(e.target.getAttribute('data-eq'));
    const campo = e.target.getAttribute('data-campo');
    const evapIdx = e.target.getAttribute('data-evap');
    if (!eqId || !campo) return;
    const eq = ctEquipamentos.find(x => x.id === eqId);
    if (!eq) return;
    if (evapIdx !== null) {
      const idx = parseInt(evapIdx);
      eq.evaps[idx][campo] = campo === 'qtd' ? Math.max(1, parseInt(e.target.value) || 1) : e.target.value;
      ctCalcular();
      return;
    }
    if (campo === 'tipo') {
      eq.tipo = e.target.value;
      if ((e.target.value === 'multi' || e.target.value === 'vrf') && !eq.evaps) eq.evaps = [{ porte: '9k', qtd: 1 }];
      ctRenderEquip();
      return;
    }
    eq[campo] = campo === 'qtd' ? Math.max(1, parseInt(e.target.value) || 1) : e.target.value;
    ctCalcular();
  });

  document.getElementById('ctListaEquip').addEventListener('click', (e) => {
    const remEquip = e.target.getAttribute('data-remove-equip');
    if (remEquip) { ctEquipamentos = ctEquipamentos.filter(x => x.id !== parseInt(remEquip)); ctRenderEquip(); return; }
    const qtdMais = e.target.getAttribute('data-qtd-mais');
    if (qtdMais) { const eq = ctEquipamentos.find(x => x.id === parseInt(qtdMais)); if (eq) { eq.qtd = Math.max(1, parseInt(eq.qtd) || 1) + 1; ctRenderEquip(); } return; }
    const qtdMenos = e.target.getAttribute('data-qtd-menos');
    if (qtdMenos) { const eq = ctEquipamentos.find(x => x.id === parseInt(qtdMenos)); if (eq) { eq.qtd = Math.max(1, (parseInt(eq.qtd) || 1) - 1); ctRenderEquip(); } return; }
    const evapMais = e.target.getAttribute('data-evap-mais');
    if (evapMais) {
      const [eqId, idx] = evapMais.split(':').map(Number);
      const eq = ctEquipamentos.find(x => x.id === eqId);
      if (eq && eq.evaps && eq.evaps[idx]) { eq.evaps[idx].qtd = Math.max(1, parseInt(eq.evaps[idx].qtd) || 1) + 1; ctRenderEquip(); }
      return;
    }
    const duplicar = e.target.getAttribute('data-duplicar-equip');
    if (duplicar) {
      const idx = ctEquipamentos.findIndex(x => x.id === parseInt(duplicar));
      if (idx >= 0) {
        // Cópia profunda com id novo: editar a cópia não altera o item original.
        const copia = JSON.parse(JSON.stringify(ctEquipamentos[idx]));
        copia.id = ++ctContadorId;
        ctEquipamentos.splice(idx + 1, 0, copia);
        ctRenderEquip();
      }
      return;
    }
    const addEvap = e.target.getAttribute('data-add-evap');
    if (addEvap) { const eq = ctEquipamentos.find(x => x.id === parseInt(addEvap)); eq.evaps.push({ porte: '9k', qtd: 1 }); ctRenderEquip(); return; }
    const remEvap = e.target.getAttribute('data-remove-evap');
    if (remEvap) {
      const [eqId, idx] = remEvap.split(':').map(Number);
      const eq = ctEquipamentos.find(x => x.id === eqId);
      eq.evaps.splice(idx, 1);
      if (eq.evaps.length === 0) eq.evaps.push({ porte: '9k', qtd: 1 });
      ctRenderEquip();
    }
  });

  document.getElementById('ctDistanciaKm').addEventListener('input', ctCalcular);
  document.getElementById('ctFreqPreset').addEventListener('change', () => {
    document.getElementById('ctFreqCustomWrap').classList.toggle('hidden', document.getElementById('ctFreqPreset').value !== 'custom');
    ctCalcular();
  });
  document.getElementById('ctFreqCustom').addEventListener('input', ctCalcular);
  // Só os campos da tabela de preços marcam alteração pendente.
  Object.keys(CT_VALORES_PADRAO).forEach(id => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', () => { ctCalcular(); ctMarcarPrecosNaoSalvos(); });
  });
  document.getElementById('ctSalvarPrecosBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, ctSalvarConfig));

  document.getElementById('ctClienteSelect').addEventListener('change', (e) => {
    const c = ctClientesCache.find(c => c.id === e.target.value);
    if (c) {
      document.getElementById('ctClienteContato').value = c.telefone || '';
      document.getElementById('ctClienteEndereco').value = c.endereco || '';
    }
  });

  document.getElementById('ctVerPropostaBtn').addEventListener('click', ctMontarProposta);
  document.getElementById('ctVoltarPropostaBtn').addEventListener('click', () => {
    document.getElementById('ctPropostaView').classList.add('hidden');
    document.getElementById('ctEditor').classList.remove('hidden');
  });
  document.getElementById('ctPrintBtn').addEventListener('click', () => window.print());
  document.getElementById('ctWhatsappBtn').addEventListener('click', () => {
    const ta = document.getElementById('ctWhatsappText');
    ta.classList.remove('hidden');
    ta.select();
    try { navigator.clipboard.writeText(ta.value); } catch (e) { try { document.execCommand('copy'); } catch (e2) {} }
  });

  document.getElementById('ctSalvarBtn').addEventListener('click', (e) => comCarregamento(e.currentTarget, ctSalvarContrato));
  document.getElementById('ctGerarContratoBtn').addEventListener('click', ctMontarContrato);
  document.getElementById('ctVoltarContratoBtn').addEventListener('click', () => {
    document.getElementById('ctContratoView').classList.add('hidden');
    document.getElementById('ctEditor').classList.remove('hidden');
  });
  document.getElementById('ctPrintContratoBtn').addEventListener('click', () => window.print());
}

function ctNomeClienteSelecionado() {
  const sel = document.getElementById('ctClienteSelect');
  const c = ctClientesCache.find(c => c.id === sel.value);
  return c ? c.nome : '';
}

function ctMontarProposta() {
  const c = ctCfg();
  const linhas = [];
  let totalEquip = 0;
  ctEquipamentos.forEach(e => {
    const valor = ctCalcularItem(e, c);
    totalEquip += valor;
    const ehMultiplo = (e.tipo === 'multi' || e.tipo === 'vrf');
    const porteTxt = ehMultiplo ? (e.evaps || []).map(ev => `${ev.qtd}x ${ev.porte}`).join(', ') : e.porte;
    const qtdTxt = ehMultiplo ? (e.evaps || []).reduce((s, ev) => s + (parseInt(ev.qtd) || 1), 0) : e.qtd;
    linhas.push({ titulo: CT_TIPOS.find(t => t.id === e.tipo).label, detalhe: `${porteTxt} · ${qtdTxt}x · acesso ${CT_ACESSOS.find(a => a.id === e.acesso).label.toLowerCase()}`, valor });
  });
  const km = parseFloat(document.getElementById('ctDistanciaKm').value) || 0;
  const custoKm = km * (c.pKm || 0);
  const totalVisita = totalEquip + custoKm;
  const visitas = ctVisitasPorAno();
  const totalAnual = totalVisita * visitas;
  const nomeCliente = ctNomeClienteSelecionado();

  document.getElementById('ctPropostaItems').innerHTML = linhas.map(l => `<div class="proposal-item"><div class="titulo">${esc(l.titulo)}</div><div class="detalhe">${esc(l.detalhe)}</div><div class="preco">${money(l.valor)}</div></div>`).join('')
    + `<div class="proposal-item"><div class="titulo">Deslocamento</div><div class="detalhe">${km} km (ida e volta)</div><div class="preco">${money(custoKm)}</div></div>`;
  document.getElementById('ctPropostaTotal').textContent = money(totalVisita);
  document.getElementById('ctPropostaCondicoes').innerHTML = `<b>Condições</b>${visitas}x de visitas por ano · total anual estimado ${money(totalAnual)}. Inclui deslocamento. Peças e materiais não inclusos — orçados à parte quando necessário.`;

  const whatsLines = linhas.map(l => `• ${l.titulo} (${l.detalhe}): ${money(l.valor)}`);
  const whatsText = `Orçamento — Contrato de manutenção — ${empresaAtual.nome_empresa}` + (nomeCliente ? ' — ' + nomeCliente : '') + '\n\n' + whatsLines.join('\n') + `\n\nValor por visita: ${money(totalVisita)}\n${visitas}x/ano · Total anual estimado: ${money(totalAnual)}`;
  document.getElementById('ctWhatsappText').value = whatsText;

  document.getElementById('ctEditor').classList.add('hidden');
  document.getElementById('ctPropostaView').classList.remove('hidden');
}

async function ctSalvarContrato() {
  const msg = document.getElementById('ctSalvarMsg');
  const clienteId = document.getElementById('ctClienteSelect').value;
  if (!clienteId) { msg.className = 'msg erro'; msg.textContent = 'Selecione um cliente cadastrado (aba Clientes) pra salvar o contrato.'; marcarCampoInvalido(document.getElementById('ctClienteSelect')); return; }
  const c = ctCfg();
  const totalEquip = ctEquipamentos.reduce((s, e) => s + ctCalcularItem(e, c), 0);
  const km = parseFloat(document.getElementById('ctDistanciaKm').value) || 0;
  const custoKm = km * (c.pKm || 0);
  const totalVisita = totalEquip + custoKm;
  const visitas = ctVisitasPorAno();
  const totalAnual = totalVisita * visitas;

  const dados = {
    equipamentos: ctEquipamentos.map(({ id, ...resto }) => resto),
    distanciaKm: km,
    freqPreset: document.getElementById('ctFreqPreset').value,
    freqCustom: document.getElementById('ctFreqCustom').value,
    tipoLocal: document.getElementById('ctClienteTipo').value,
    cnpj: document.getElementById('ctClienteCnpj').value,
    responsavel: document.getElementById('ctClienteResponsavel').value,
    contato: document.getElementById('ctClienteContato').value,
    endereco: document.getElementById('ctClienteEndereco').value
  };

  const { data, error } = await supabaseClient.from('contratos').insert({
    empresa_id: empresaAtual.id,
    cliente_id: clienteId,
    dados,
    valor_visita: totalVisita,
    valor_anual: totalAnual,
    status: 'rascunho'
  }).select().single();

  if (error) { msg.className = 'msg erro'; msg.textContent = 'Erro ao salvar contrato.'; return; }
  ctContratoSalvoId = data.id;
  msg.className = 'msg ok'; msg.textContent = 'Contrato salvo no histórico do cliente!';
  avancarTour('orcamento');
}

function ctMontarContrato() {
  const override = document.getElementById('ctTipoOverride').value;
  const { btu } = ctCargaTermicaTotal();
  const ehGrande = override === 'auto' ? (btu >= 60000) : (override === 'grande');

  const nomeCliente = esc(ctNomeClienteSelecionado() || '________________________');
  const tipoLocal = esc(document.getElementById('ctClienteTipo').value);
  const enderecoCliente = esc(document.getElementById('ctClienteEndereco').value || '________________________');
  const cnpjCliente = esc(document.getElementById('ctClienteCnpj').value || '________________________');
  const responsavelCliente = esc(document.getElementById('ctClienteResponsavel').value || '________________________');

  const c = ctCfg();
  const totalEquip = ctEquipamentos.reduce((s, e) => s + ctCalcularItem(e, c), 0);
  const km = parseFloat(document.getElementById('ctDistanciaKm').value) || 0;
  const custoKm = km * (c.pKm || 0);
  const totalVisita = totalEquip + custoKm;
  const visitas = ctVisitasPorAno();
  const totalAnual = totalVisita * visitas;
  const dataHoje = new Date().toLocaleDateString('pt-BR');

  const linhasEquip = ctEquipamentos.map((e, i) => {
    const ehMultiplo = (e.tipo === 'multi' || e.tipo === 'vrf');
    const tipoLbl = CT_TIPOS.find(t => t.id === e.tipo).label;
    const porteCol = ehMultiplo ? (e.evaps || []).map(ev => `${ev.qtd}x ${ev.porte}`).join(', ') : e.porte;
    const qtdCol = ehMultiplo ? (e.evaps || []).reduce((s, ev) => s + (parseInt(ev.qtd) || 1), 0) : e.qtd;
    return `<tr><td style="padding:6px 8px; border-bottom:1px solid var(--cinza-linha);">${i + 1}</td><td style="padding:6px 8px; border-bottom:1px solid var(--cinza-linha);">${esc(tipoLbl)}</td><td style="padding:6px 8px; border-bottom:1px solid var(--cinza-linha);">${esc(porteCol)}</td><td style="padding:6px 8px; border-bottom:1px solid var(--cinza-linha);">${qtdCol}</td></tr>`;
  }).join('');

  const clausulaRT = ehGrande ? `
    <p><b>CLÁUSULA 4ª – DA RESPONSABILIDADE TÉCNICA.</b> A CONTRATADA indicará profissional habilitado, devidamente registrado no CREA/CFT sob o nº ____________, como Responsável Técnico (RT) pela execução do PMOC, cabendo a este a emissão da respectiva Anotação de Responsabilidade Técnica (ART), cujo custo correrá por conta de ____________.</p>
    <p><b>CLÁUSULA 5ª – DO LIVRO DE REGISTRO.</b> A CONTRATADA manterá disponível no estabelecimento da CONTRATANTE, ou em meio digital de fácil acesso, o registro de todas as intervenções realizadas, ficando à disposição dos órgãos de vigilância sanitária e demais autoridades fiscalizadoras.</p>
  ` : `<p><b>CLÁUSULA 4ª – DO REGISTRO DAS ATIVIDADES.</b> A CONTRATADA manterá registro simplificado das visitas realizadas, com data e descrição sucinta dos serviços executados, disponibilizando-o à CONTRATANTE sempre que solicitado.</p>`;

  const objetoTexto = ehGrande
    ? `O presente contrato tem por objeto a prestação, pela CONTRATADA à CONTRATANTE, de serviços de manutenção preventiva e execução do Plano de Manutenção, Operação e Controle (PMOC) dos sistemas de climatização relacionados no Anexo I, em conformidade com a Lei Federal nº 13.589/2018 e com a norma técnica ABNT NBR 13971, sob responsabilidade técnica de profissional habilitado nos termos da Cláusula 4ª.`
    : `O presente contrato tem por objeto a prestação, pela CONTRATADA à CONTRATANTE, de serviços de manutenção preventiva periódica dos equipamentos relacionados no Anexo I, incluindo a elaboração e execução do PMOC em sua forma simplificada, nos termos da Lei Federal nº 13.589/2018, aplicável a sistemas com carga térmica total inferior a 60.000 BTU/h (5 TR), dispensando-se a indicação de responsável técnico habilitado e a emissão de ART.`;

  const n = ehGrande ? { obrigContratante: '6ª', obrigContratada: '7ª', pecas: '8ª', valor: '9ª', vigencia: '10ª', rescisao: '11ª', foro: '12ª' }
    : { obrigContratante: '5ª', obrigContratada: '6ª', pecas: '7ª', valor: '8ª', vigencia: '9ª', rescisao: '10ª', foro: '11ª' };

  document.getElementById('ctContratoConteudo').innerHTML = `
    <h2 style="text-align:center; font-family:'Manrope',sans-serif; font-size:18px; color:var(--escuro); margin-bottom:2px;">CONTRATO DE PRESTAÇÃO DE SERVIÇOS DE MANUTENÇÃO</h2>
    <p style="text-align:center; color:var(--azul); font-style:italic; font-size:12.5px; margin-top:0;">PMOC — Plano de Manutenção, Operação e Controle · ${ehGrande ? 'com Responsabilidade Técnica' : 'modelo simplificado'}</p>

    <h3 style="border-bottom:2px solid var(--ambar); padding-bottom:4px; font-size:14px; color:var(--escuro);">Partes</h3>
    <p><b>CONTRATANTE:</b> ${nomeCliente}<br><b>Tipo de local:</b> ${tipoLocal}<br><b>Endereço:</b> ${enderecoCliente}<br><b>CNPJ/CPF:</b> ${cnpjCliente}<br><b>Representante legal:</b> ${responsavelCliente}</p>
    <p>doravante denominada CONTRATANTE; e, de outro lado,</p>
    <p><b>CONTRATADA:</b> ${esc(empresaAtual.nome_empresa)}<br><b>Contato:</b> ${esc((empresaAtual.precos.dadosEmpresa && empresaAtual.precos.dadosEmpresa.telefone) || '________________________')}<br><b>CNPJ:</b> ${esc((empresaAtual.precos.dadosEmpresa && empresaAtual.precos.dadosEmpresa.cnpj) || '________________________')}</p>
    <p>doravante denominada CONTRATADA, têm entre si justo e contratado o que segue.</p>

    <h3 style="border-bottom:2px solid var(--ambar); padding-bottom:4px; font-size:14px; color:var(--escuro);">Cláusulas</h3>
    <p><b>CLÁUSULA 1ª – DO OBJETO.</b> ${objetoTexto}</p>
    <p><b>CLÁUSULA 2ª – DOS EQUIPAMENTOS.</b> Os equipamentos objeto deste contrato estão relacionados no Anexo I, parte integrante deste instrumento, o qual será atualizado sempre que houver inclusão, substituição ou baixa de equipamentos.</p>
    <p><b>CLÁUSULA 3ª – DA PERIODICIDADE E DAS ATIVIDADES.</b> As visitas de manutenção ocorrerão na frequência de ${visitas} vez(es) ao ano, compreendendo limpeza e/ou substituição de filtros, higienização de bandejas e drenos, verificação de gás refrigerante, inspeção de componentes elétricos e mecânicos, e demais procedimentos previstos na ABNT NBR 13971, com relatório entregue à CONTRATANTE após cada visita.</p>
    ${clausulaRT}
    <p><b>CLÁUSULA ${n.obrigContratante} – DAS OBRIGAÇÕES DA CONTRATANTE.</b> Permitir livre acesso da equipe da CONTRATADA aos equipamentos; comunicar previamente qualquer alteração no parque de equipamentos; e zelar pelo uso adequado dos sistemas entre as visitas.</p>
    <p><b>CLÁUSULA ${n.obrigContratada} – DAS OBRIGAÇÕES DA CONTRATADA.</b> Executar os serviços conforme cronograma e boas práticas técnicas, utilizando EPI e observando as normas de segurança do trabalho.</p>
    <p><b>CLÁUSULA ${n.pecas} – DE PEÇAS E MATERIAIS.</b> Este contrato compreende exclusivamente mão de obra de manutenção preventiva. Peças e materiais de reposição não estão inclusos, sendo orçados à parte e executados somente mediante aprovação da CONTRATANTE.</p>
    <p><b>CLÁUSULA ${n.valor} – DO VALOR E FORMA DE PAGAMENTO.</b> Pelos serviços prestados, a CONTRATANTE pagará à CONTRATADA o valor de ${money(totalVisita)} por visita, totalizando ${money(totalAnual)} ao ano, com vencimento a combinar, podendo o valor ser reajustado anualmente pelo índice IGP-M/IPCA.</p>
    <p><b>CLÁUSULA ${n.vigencia} – DA VIGÊNCIA E RENOVAÇÃO.</b> O presente contrato vigorará pelo prazo de 12 (doze) meses a contar da assinatura, renovando-se automaticamente por períodos iguais, salvo manifestação em contrário com antecedência mínima de 30 dias.</p>
    <p><b>CLÁUSULA ${n.rescisao} – DA RESCISÃO.</b> Qualquer das partes poderá rescindir o contrato mediante aviso prévio de 30 dias, sem prejuízo do pagamento pelos serviços já executados.</p>
    <p><b>CLÁUSULA ${n.foro} – DO FORO.</b> Fica eleito o foro da comarca de ________________________ para dirimir quaisquer controvérsias oriundas deste contrato.</p>

    <p style="margin-top:20px;">${dataHoje}.</p>
    <div style="text-align:center; margin-top:50px;"><div style="border-top:1px solid #333; width:280px; margin:0 auto; padding-top:6px; font-weight:600; font-size:13px;">CONTRATANTE — ${nomeCliente}</div></div>
    <div style="text-align:center; margin-top:40px;"><div style="border-top:1px solid #333; width:280px; margin:0 auto; padding-top:6px; font-weight:600; font-size:13px;">CONTRATADA — ${esc(empresaAtual.nome_empresa)}</div></div>

    <h3 style="border-bottom:2px solid var(--ambar); padding-bottom:4px; font-size:14px; color:var(--escuro); margin-top:32px;">Anexo I — Relação de Equipamentos</h3>
    <table style="width:100%; border-collapse:collapse; font-size:12.5px; margin-top:8px;">
      <thead><tr style="background:var(--cinza-claro);"><th style="text-align:left; padding:6px 8px;">Item</th><th style="text-align:left; padding:6px 8px;">Tipo</th><th style="text-align:left; padding:6px 8px;">Porte</th><th style="text-align:left; padding:6px 8px;">Qtd.</th></tr></thead>
      <tbody>${linhasEquip}</tbody>
    </table>
    <p style="margin-top:12px; font-size:12.5px;"><b>Frequência:</b> ${visitas}x/ano · <b>Deslocamento:</b> ${km} km · <b>Valor/visita:</b> ${money(totalVisita)} · <b>Valor anual estimado:</b> ${money(totalAnual)}</p>
    <p style="font-size:11px; color:var(--cinza-texto); margin-top:16px;">Minuta gerada automaticamente a partir do orçamento. Revise dados cadastrais (CNPJ, RT, foro) antes de formalizar.</p>
    <div class="proposal-marca">feito no Cosmos Clima <span class="marca-by">by Estelar</span></div>
  `;

  document.getElementById('ctEditor').classList.add('hidden');
  document.getElementById('ctContratoView').classList.remove('hidden');
}


// === FIX: expor funções para onclick do HTML ===
try {
  const _expor = { sair, iniciar, mostrarAba, salvarDadosEmpresa, carregarStatusGoogle, vincularGoogle,
    renderInicio, irParaNovoClienteAtalho, irParaNovaOS, renderClientes, clCarregarLista, clVerDetalhes,
    clSalvarEdicao, clExcluir, clSalvarNovo, clVerOrcamento, orcExcluir, orcEditar, irParaFichaCliente, clAbrirAgendaItem,
    osAbrirComContexto, clExcluir, renderAgenda, agSalvarNovo, agAtualizarStatus, agAtualizarDinamico, irParaKanbanOS,
    agRenderKanban, cpSalvar, cpExcluir, agRenderCalendario, agRenderDia, voltarDoOS, osCriarCompromissoVinculado,
    osConfirmarAgendamento, osSalvar, osExcluir, renderAvulso, avSalvarOrcamento, avSalvarConfig, novoItemAvulso,
    renderContrato, ctSalvarContrato, ctExcluirContrato, ctNovoEquip, iniciarTrialCompleto, cancelarAssinatura,
    eqSalvarNovo, eqToggleAtivo, eqVerDetalhes, eqMostrarEdicao, eqSalvarEdicao, eqHistSalvar, eqOsSincronizarSelecao };
  Object.entries(_expor).forEach(([k,v])=>{ if(typeof v==='function') window[k]=v; });
  window.empresaAtual = empresaAtual;
  // keep empresaAtual updated via getter
  Object.defineProperty(window, 'empresaAtual', { get: ()=> empresaAtual, set: (v)=>{ empresaAtual=v; } });
} catch(e){ console.warn('expor falhou', e); }

window.sair = sair;
window.salvarDadosEmpresa = salvarDadosEmpresa;


supabaseClient.auth.onAuthStateChange(async (event, session) => {
  if (session && session.provider_token && session.provider_refresh_token && empresaAtual) {
    // Acabou de voltar do consentimento do Google com um refresh token novo —
    // é o momento (e o único) em que esse valor fica disponível pra gente salvar.
    await supabaseClient.from('empresas').update({ google_calendar_refresh_token: session.provider_refresh_token }).eq('id', empresaAtual.id);
    empresaAtual.google_calendar_refresh_token = session.provider_refresh_token;
  }
});

iniciar();
