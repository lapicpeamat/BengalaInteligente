"use strict";

// ===================== CALIBRAÇÃO =====================
// Estes valores são estimativas experimentais da câmera deste aparelho.
const DISTANCIA_FOCAL = 500;
const LARGURA_PADRAO = 0.50;
const LARGURA_CORREDOR = 0.90;
const DISTANCIA_ALERTA = 1.50;
const PASSO_PADRAO = 0.70;
const CONFIANCA_MINIMA = 0.52;
const CONFIACOES_PARA_RASTREAR = 2;
const JANELA_HISTORICO_MS = 3200;
const INTERVALO_FALA_MS = 5000;
const MAX_OBJETOS = 8;
const MODO_RAPIDO = true;

// Nomes conhecidos pelo COCO-SSD e larguras médias usadas apenas na estimativa.
const OBJETOS = {
  person: ["pessoa", 0.45], bicycle:["bicicleta",0.60], car:["carro",1.80],
  motorcycle:["moto",0.80], bus:["ônibus",2.50], truck:["caminhão",2.50],
  trafficlight:["semáforo",0.35], bench:["banco",1.50], dog:["cachorro",0.35],
  cat:["gato",0.25], backpack:["mochila",0.30], suitcase:["mala",0.45],
  bottle:["garrafa",0.07], chair:["cadeira",0.50], couch:["sofá",2.00],
  pottedplant:["vaso de planta",0.40], bed:["cama",1.50], diningtable:["mesa",1.20],
  tv:["televisão",1.00], laptop:["notebook",0.35], refrigerator:["geladeira",0.70],
  "traffic light":["semáforo",0.35], "potted plant":["vaso de planta",0.40],
  "dining table":["mesa",1.20]
};

const $ = id => document.getElementById(id);
const video = $("video");
const canvas = $("overlay");
const ctx = canvas.getContext("2d");
const startButton = $("startButton");
const startLabel = $("startLabel");
const stepInput = $("stepInput");
const diagnosticButton = $("diagnosticButton");
const muteButton = $("muteButton");

let modelo = null;
let iniciando = false;
let ativo = false;
let modoDiagnostico = false;
let somLigado = true;
let ultimaFala = 0;
let proximaVibracao = 0;
let ultimoObjetoPrincipal = null;
let nextTrackId = 1;
let tracks = [];

// ========== FUNÇÕES DE VOZ E INTERFACE ==========
function falar(texto) {
  if (!somLigado) return;
  speechSynthesis.cancel();
  const fala = new SpeechSynthesisUtterance(texto);
  fala.lang = "pt-BR";
  fala.rate = 1;
  speechSynthesis.speak(fala);
}

function setStatus(text, type = "") {
  $("systemStatus").textContent = text;
  $("systemStatus").style.color =
    type === "danger" ? "var(--red)" : type === "warning" ? "var(--amber)" : "var(--green)";
}

function definirAlerta(nivel, titulo, detalhe, objeto = "") {
  const card = $("alertCard");
  card.classList.remove("warning", "danger");
  if (nivel === "warning") card.classList.add("warning");
  if (nivel === "danger") card.classList.add("danger");
  $("alertIcon").textContent = nivel === "danger" ? "!" : nivel === "warning" ? "▲" : "●";
  $("alertTitle").textContent = titulo;
  $("alertDetail").textContent = detalhe;
  $("objectValue").textContent = objeto || "-";
}

function resetarMetricas() {
  $("distanceValue").textContent = "-";
  $("stepsValue").textContent = "-";
  $("speedValue").textContent = "-";
  $("etaValue").textContent = "-";
  $("confidenceValue").textContent = "-";
  ["leftLevel","centerLevel","rightLevel"].forEach(id => $(id).textContent = "--");
  ["zoneLeft","zoneCenter","zoneRight"].forEach(id => $(id).className = $(id).className.replace(/\b(busy|blocked|free)\b/g, ""));
}

// ========== TRADUÇÃO E MEDIDA ==========
function dadosObjeto(classe) {
  const item = OBJETOS[classe] || [classe, LARGURA_PADRAO];
  return { nome: item[0], largura: item[1] };
}

function calcularDistancia(larguraPixels, larguraReal) {
  if (!larguraPixels || larguraPixels <= 0) return null;
  return (larguraReal * DISTANCIA_FOCAL) / larguraPixels;
}

function calcularPassos(distancia) {
  const informado = parseFloat(stepInput.value);
  const passo = informado > 0 ? informado : PASSO_PADRAO;
  return distancia / passo;
}

// ========== RASTREAMENTO ==========
// Associa somente objetos próximos no espaço e com a mesma classe.
// Assim, uma cadeira não recebe a velocidade nem a história de uma mesa.
function intersecaoSobreUniao(a, b) {
  const ax2 = a[0] + a[2], ay2 = a[1] + a[3];
  const bx2 = b[0] + b[2], by2 = b[1] + b[3];
  const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(ay2, by2) - Math.max(a[1], b[1]));
  const intersecao = ix * iy;
  const uniao = a[2] * a[3] + b[2] * b[3] - intersecao;
  return uniao ? intersecao / uniao : 0;
}

function atualizarTracks(previsoes, agora) {
  const ativos = [];
  for (const pred of previsoes) {
    if (pred.score < CONFIANCA_MINIMA) continue;
    let melhor = null;
    let melhorNota = -Infinity;
    for (const track of tracks) {
      if (track.class !== pred.class) continue;
      const iou = intersecaoSobreUniao(track.bbox, pred.bbox);
      const dx = track.centerX - (pred.bbox[0] + pred.bbox[2] / 2);
      const dy = track.centerY - (pred.bbox[1] + pred.bbox[3] / 2);
      const deslocamento = Math.sqrt(dx * dx + dy * dy);
      const nota = iou * 100 - deslocamento / Math.max(track.bbox[2], 1);
      if (nota > melhorNota) {
        melhor = track;
        melhorNota = nota;
      }
    }

    if (!melhor || melhorNota < 30) {
      melhor = { id: nextTrackId++, class: pred.class, confirmations: 0, history: [] };
      tracks.push(melhor);
    }

    melhor.confirmations += 1;
    melhor.bbox = pred.bbox;
    melhor.score = pred.score;
    melhor.centerX = pred.bbox[0] + pred.bbox[2] / 2;
    melhor.centerY = pred.bbox[1] + pred.bbox[3] / 2;
    melhor.lastSeen = agora;

    const dados = dadosObjeto(pred.class);
    const distancia = calcularDistancia(pred.bbox[2], dados.largura);
    if (distancia) {
      melhor.history.push({ t: agora, d: distancia });
      melhor.history = melhor.history.filter(item => agora - item.t <= JANELA_HISTORICO_MS);
    }
    ativos.push(melhor);
  }

  tracks = tracks.filter(track =>
    ativos.includes(track) && agora - track.lastSeen < JANELA_HISTORICO_MS
  );
  return tracks.filter(track => track.confirmations >= CONFIACOES_PARA_RASTREAR);
}

function calcularVelocidade(track) {
  const amostras = track.history;
  if (amostras.length < 3 || amostras[amostras.length - 1].t - amostras[0].t < 900) return 0;
  const mediaT = amostras.reduce((s, m) => s + m.t, 0) / amostras.length;
  const mediaD = amostras.reduce((s, m) => s + m.d, 0) / amostras.length;
  let cima = 0, baixo = 0;
  for (const m of amostras) {
    cima += (m.t - mediaT) * (m.d - mediaD);
    baixo += (m.t - mediaT) * (m.t - mediaT);
  }
  if (!baixo) return 0;
  const inclinacao = cima / baixo;
  const velocidade = -inclinacao * 1000;
  return Number.isFinite(velocidade) ? Math.max(-5, Math.min(5, velocidade)) : 0;
}

// ========== ZONAS E RECOMENDAÇÃO ==========
function preencherZona(id, ocupacao) {
  const elemento = $(id);
  const niveis = {
    zoneLeft: "leftLevel",
    zoneCenter: "centerLevel",
    zoneRight: "rightLevel"
  };
  const elementoNivel = $(niveis[id]);
  elemento.className = elemento.className.replace(/\b(busy|blocked|free)\b/g, "").trim();
  if (ocupacao >= 0.65) {
    elemento.classList.add("blocked");
    elementoNivel.textContent = "ALTO";
  } else if (ocupacao >= 0.35) {
    elemento.classList.add("busy");
    elementoNivel.textContent = "MÉDIO";
  } else {
    elemento.classList.add("free");
    elementoNivel.textContent = "LIVRE";
  }
}

function analisarCaminho(tracksVisiveis) {
  const ocupacao = { esquerda: 0, centro: 0, direita: 0 };
  const largura = canvas.width || video.videoWidth || 1;
  const frente = [];
  const laterais = [];

  for (const track of tracksVisiveis) {
    const [x, y, w, h] = track.bbox;
    const centroX = x + w / 2;
    const zona = centroX < largura * 0.34 ? "esquerda"
      : centroX > largura * 0.66 ? "direita" : "centro";
    const cobertura = Math.min(1, w / (largura / 3));
    ocupacao[zona] = Math.max(ocupacao[zona], cobertura);

    const dados = dadosObjeto(track.class);
    const distancia = calcularDistancia(w, dados.largura);
    const metadeCorredor = (LARGURA_CORREDOR / 2) * DISTANCIA_FOCAL / distancia;
    const meio = largura / 2;
    const bordas = [meio - metadeCorredor, meio + metadeCorredor];

    if (x + w <= bordas[0]) laterais.push({ track, lado: "esquerda", distancia });
    else if (x >= bordas[1]) laterais.push({ track, lado: "direita", distancia });
    else frente.push({ track, distancia });
  }

  preencherZona("zoneLeft", ocupacao.esquerda);
  preencherZona("zoneCenter", ocupacao.centro);
  preencherZona("zoneRight", ocupacao.direita);

  return { frente, laterais, ocupacao };
}

function recomendarDesvio(frente, ocupacao) {
  if (!frente.length) return null;
  const evidencias = frente.filter(item => item.distancia < 3.5).length;
  if (evidencias < 1) return null;

  // Lado mais livre com base em ocupação lateral. Empate não gera rota inventada.
  const diferenca = ocupacao.esquerda - ocupacao.direita;
  if (Math.abs(diferenca) < 0.12) return null;
  return diferenca > 0 ? "direita" : "esquerda";
}

// ========== VIBRAÇÃO ==========
// Uma única rotina decide todos os padrões. Ela não recebe chamadas repetidas da IA.
function atualizarVibracao() {
  if (!ativo || !navigator.vibrate) return;
  const agora = performance.now();
  if (!ultimoObjetoPrincipal || agora - ultimoObjetoPrincipal.t > 900) {
    navigator.vibrate(0);
    proximaVibracao = 0;
    return;
  }

  const distancia = ultimoObjetoPrincipal.distancia;
  if (distancia >= DISTANCIA_ALERTA) {
    navigator.vibrate(0);
    proximaVibracao = 0;
    return;
  }
  if (agora < proximaVibracao) return;

  let padrao;
  let pausa;
  if (distancia < 0.45) { padrao = [180, 70, 180]; pausa = 120; }
  else if (distancia < 0.90) { padrao = [160, 100, 160]; pausa = 280; }
  else { padrao = [120, 100, 120]; pausa = 500; }

  navigator.vibrate(padrao);
  proximaVibracao = agora + padrao.reduce((s, n) => s + n, 0) + pausa;
}

// ========== DESENHO E PROCESSAMENTO ==========
function desenhar(previsoes, principal, analise) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.lineWidth = Math.max(2, canvas.width / 180);

  if (modoDiagnostico) {
    ctx.font = "12px system-ui";
    ctx.strokeStyle = "rgba(220,220,220,.65)";
    ctx.fillStyle = "rgba(220,220,220,.9)";
    for (const pred of previsoes) {
      ctx.strokeRect(...pred.bbox);
      ctx.fillText(pred.class + " " + Math.round(pred.score * 100) + "%", pred.bbox[0] + 3, pred.bbox[1] + 14);
    }
  }

  if (!principal) return;
  const dados = dadosObjeto(principal.class);
  const [x, y, w, h] = principal.bbox;
  const distancia = calcularDistancia(w, dados.largura);
  ctx.strokeStyle = "#37e892";
  ctx.fillStyle = "#37e892";
  ctx.strokeRect(x, y, w, h);
  ctx.font = "bold " + Math.max(14, canvas.width / 28) + "px system-ui";
  ctx.fillText(dados.nome + " ~" + distancia.toFixed(1) + " m", x + 4, Math.max(y - 8, 18));

  const itemFrente = analise.frente.find(item => item.track.id === principal.id);
  if (itemFrente) ctx.fillStyle = "#ff645c";
  else ctx.fillStyle = "#62b7ff";
  ctx.beginPath();
  ctx.arc(principal.centerX, principal.centerY, 5, 0, Math.PI * 2);
  ctx.fill();
}

function processar(previsoes) {
  const agora = performance.now();
  const tracksVisiveis = atualizarTracks(previsoes, agora);
  const analise = analisarCaminho(tracksVisiveis);

  if (!tracksVisiveis.length) {
    ultimoObjetoPrincipal = null;
    desenhar(previsoes, null, analise);
    resetarMetricas();
    definirAlerta("", "Nenhum objeto confirmado", "Caminho sem leitura suficiente.");
    setStatus("Procurando");
    return;
  }

  const principal = [...tracksVisiveis].sort((a, b) => {
    const da = calcularDistancia(a.bbox[2], dadosObjeto(a.class).largura);
    const db = calcularDistancia(b.bbox[2], dadosObjeto(b.class).largura);
    const na = analise.frente.some(item => item.track.id === a.id) ? 0 : 1;
    const nb = analise.frente.some(item => item.track.id === b.id) ? 0 : 1;
    return na - nb || da - db;
  })[0];

  const dados = dadosObjeto(principal.class);
  const distancia = calcularDistancia(principal.bbox[2], dados.largura);
  const passos = calcularPassos(distancia);
  const velocidade = calcularVelocidade(principal);
  const itemFrente = analise.frente.find(item => item.track.id === principal.id);
  const itemLateral = analise.laterais.find(item => item.track.id === principal.id);
  const desvio = recomendarDesvio(analise.frente, analise.ocupacao);
  const velocidadePositiva = velocidade > 0.05;
  const tempo = velocidadePositiva ? distancia / velocidade : null;

  desenhar(previsoes, principal, analise);
  $("distanceValue").textContent = "~ " + distancia.toFixed(1) + " m";
  $("stepsValue").textContent = "~ " + passos.toFixed(1);
  $("speedValue").textContent = (velocidadePositiva ? "+" : "") + velocidade.toFixed(2) + " m/s";
  $("etaValue").textContent = tempo ? "~ " + tempo.toFixed(1) + " s" : "indefinido";
  $("confidenceValue").textContent = Math.round(principal.score * 100) + "%";

  if (itemFrente) {
    ultimoObjetoPrincipal = { t: agora, distancia };
    if (desvio) {
      const nivel = distancia < 0.75 ? "danger" : distancia < DISTANCIA_ALERTA ? "warning" : "";
      definirAlerta(nivel, "Desvie à " + desvio, dados.nome + " à frente. Espaço lateral maior identificado.", dados.nome);
      setStatus("Obstáculo à frente", nivel);
    } else {
      const nivel = distancia < DISTANCIA_ALERTA ? "warning" : "";
      definirAlerta(nivel, "Direção incerta", "Não há evidência suficiente para recomendar esquerda ou direita.", dados.nome);
      setStatus("Espaço incerto", nivel);
    }
  } else if (itemLateral) {
    ultimoObjetoPrincipal = null;
    navigator.vibrate(0);
    definirAlerta("", dados.nome + " à " + itemLateral.lado, "Objeto lateral. Caminho central não bloqueado.", dados.nome);
    setStatus("Objeto lateral");
  } else {
    ultimoObjetoPrincipal = null;
  }

  // A fala só muda de assunto a cada intervalo definido e confirma o que foi visto.
  if (agora - ultimaFala >= INTERVALO_FALA_MS && !speechSynthesis.speaking) {
    const metros = distancia.toFixed(1).replace(".", ",");
    const n = Math.round(passos);
    let frase;
    if (itemFrente) {
      const conselho = desvio ? "Desvie para a " + desvio : "Direção incerta, não há desvio confirmado";
      frase = dados.nome + " à frente, aproximadamente " + metros + " metros ou " + n +
        (n === 1 ? " passo" : " passos") + ". " + conselho;
    } else if (itemLateral) {
      frase = dados.nome + " à " + itemLateral.lado + ", aproximadamente " +
        metros + " metros. Caminho central livre";
    } else {
      frase = dados.nome + " detectado";
    }
    falar(frase);
    ultimaFala = agora;
  }
}

async function detectar() {
  if (!ativo) return;
  try {
    // Não tenta inferir enquanto o vídeo ainda não publicou o primeiro quadro.
    if (video.readyState < 2 || video.videoWidth < 1 || video.videoHeight < 1) {
      setStatus("Aguardando câmera");
      setTimeout(detectar, 150);
      return;
    }

    const previsoes = await modelo.detect(video, MAX_OBJETOS);
    if (canvas.width !== video.videoWidth) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
    }
    if (modoDiagnostico) {
      $("diagnosticPanel").hidden = false;
      $("diagnosticList").innerHTML = previsoes.map(p =>
        `<div>${p.class}: ${Math.round(p.score * 100)}%</div>`
      ).join("");
    } else {
      $("diagnosticPanel").hidden = true;
    }
    processar(previsoes);
  } catch (erro) {
    setStatus("Erro de detecção", "danger");
    const motivo = erro && erro.message ? erro.message : String(erro);
    definirAlerta("danger", "Erro de detecção", motivo);
    console.error("Erro na detecção:", erro);
  }
  setTimeout(detectar, MODO_RAPIDO ? 0 : 80);
}

// ========== INICIALIZAÇÃO ==========
async function iniciar() {
  if (iniciando) return;
  iniciando = true;
  startButton.disabled = true;
  falar("Iniciando visão assistiva");
  if (navigator.vibrate) navigator.vibrate(100);

  try {
    if (!navigator.mediaDevices) throw new Error("A câmera exige HTTPS ou localhost.");
    if (typeof cocoSsd === "undefined") throw new Error("A biblioteca da IA não carregou. Verifique a internet.");

    setStatus("Abrindo câmera");
    const fluxo = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
    video.srcObject = fluxo;
    await video.play();

    setStatus("Carregando IA");
    modelo = await cocoSsd.load({ base: "lite_mobilenet_v2" });
    ativo = true;
    iniciando = false;
    startButton.disabled = false;
    startButton.classList.add("active");
    startLabel.textContent = "Ativo";
    setStatus("Pronto - " + tf.getBackend());
    setInterval(atualizarVibracao, 100);
    detectar();
  } catch (erro) {
    iniciando = false;
    startButton.disabled = false;
    setStatus("Erro", "danger");
    definirAlerta("danger", "Não foi possível iniciar", erro.message);
  }
}

startButton.addEventListener("click", iniciar);

diagnosticButton.addEventListener("click", () => {
  modoDiagnostico = !modoDiagnostico;
  diagnosticButton.classList.toggle("active", modoDiagnostico);
  if (!modoDiagnostico) $("diagnosticPanel").hidden = true;
});

muteButton.addEventListener("click", () => {
  somLigado = !somLigado;
  muteButton.textContent = somLigado ? "Som ligado" : "Som desligado";
  muteButton.classList.toggle("active", somLigado);
  if (!somLigado) speechSynthesis.cancel();
});
