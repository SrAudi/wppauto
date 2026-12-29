/**
 * emoji-picker.js — Seletor de emojis dark embutido (zero CDN externo), com busca em PT-BR e recentes.
 */

(function (global) {
  const STORAGE_KEY = 'jc_chat_recent_emojis';
  const DEFAULT_RECENTS = ['👍', '😊', '🙏', '✅', '❤️', '👋', '🎉', '😉', '🔥', '👏', '🤝', '💻'];

  const CATEGORIES = [
    {
      id: 'recentes',
      icon: '🕒',
      label: 'Recentes',
      items: [],
    },
    {
      id: 'rostos',
      icon: '😀',
      label: 'Rostos & Emoções',
      items: [
        { char: '😀', k: 'feliz sorriso alegre smile' },
        { char: '😃', k: 'feliz sorriso alegre grin' },
        { char: '😄', k: 'sorrindo rindo feliz happy' },
        { char: '😁', k: 'sorriso dentes feliz' },
        { char: '😆', k: 'rindo gargalhada haha' },
        { char: '😅', k: 'alivio suor rindo ufa' },
        { char: '🤣', k: 'rindo chorando kkkk lol' },
        { char: '😂', k: 'rindo chorando alegria kkk' },
        { char: '🙂', k: 'sorriso leve ok' },
        { char: '😉', k: 'piscada piscando wink' },
        { char: '😊', k: 'sorriso simpatico feliz obrigado' },
        { char: '😇', k: 'anjo santo inocente' },
        { char: '🥰', k: 'apaixonado coracoes amor carinho' },
        { char: '😍', k: 'apaixonado olhos coracao amei' },
        { char: '🤩', k: 'estrelas incrivel uau top' },
        { char: '😘', k: 'beijo carinho' },
        { char: '😋', k: 'delicia gostoso lingua' },
        { char: '😜', k: 'brincadeira piscada lingua' },
        { char: '🤗', k: 'abraco acolhimento carinho' },
        { char: '🤭', k: 'ops risadinha vergonha' },
        { char: '🤔', k: 'pensando duvida analisar' },
        { char: '🫡', k: 'continencia entendido combinado' },
        { char: '😐', k: 'neutro serio' },
        { char: '🙄', k: 'revirando olhos' },
        { char: '😌', k: 'aliviado tranquilo paz' },
        { char: '😔', k: 'triste pensativo desculpa' },
        { char: '😴', k: 'sono dormindo cansado' },
        { char: '😷', k: 'mascara doente saude' },
        { char: '🤒', k: 'febre doente' },
        { char: '🤯', k: 'mente explodindo surpresa' },
        { char: '😎', k: 'oculos estilo show top' },
        { char: '🤓', k: 'nerd tecnico suporte informatica' },
        { char: '🧐', k: 'investigando verificando detalhe' },
        { char: '😕', k: 'confuso duvida' },
        { char: '😟', k: 'preocupado' },
        { char: '😮', k: 'surpreso uau' },
        { char: '😢', k: 'chorando triste lagrima' },
        { char: '😭', k: 'chorando muito triste' },
        { char: '😤', k: 'bravo frustrado' },
        { char: '😠', k: 'raiva bravo' },
        { char: '😱', k: 'susto choque' },
        { char: '🥳', k: 'festa comemoracao parabens' },
      ],
    },
    {
      id: 'gestos',
      icon: '👋',
      label: 'Gestos & Pessoas',
      items: [
        { char: '👋', k: 'oi ola tchau aceno bom dia' },
        { char: '🤚', k: 'mao pare espera' },
        { char: '✋', k: 'mao pare atencao' },
        { char: '👌', k: 'ok perfeito certo combinado' },
        { char: '🤌', k: 'perfeito detalhe' },
        { char: '✌️', k: 'paz vitoria tranquilo' },
        { char: '🤞', k: 'dedos cruzados sorte' },
        { char: '🤟', k: 'amor rock' },
        { char: '🤙', k: 'beleza combinado ligar' },
        { char: '👈', k: 'esquerda apontando' },
        { char: '👉', k: 'direita apontando confira' },
        { char: '👆', k: 'cima acima apontando' },
        { char: '👇', k: 'baixo abaixo confira' },
        { char: '👍', k: 'joia ok positivo combinado sim curtir' },
        { char: '👎', k: 'negativo nao' },
        { char: '✊', k: 'forca punho' },
        { char: '👊', k: 'toca aqui parceria' },
        { char: '👏', k: 'palmas parabens excelente' },
        { char: '🙌', k: 'comemoracao oba gratidao' },
        { char: '🤝', k: 'acordo parceria fechado negocio' },
        { char: '🙏', k: 'obrigado por favor gratidao amem' },
        { char: '💪', k: 'forca bora sucesso' },
        { char: '👀', k: 'olhos olhando verificando' },
        { char: '🙋', k: 'duvida eu aqui atendimento' },
        { char: '👨‍💻', k: 'tecnico suporte TI computador programador' },
        { char: '👩‍💻', k: 'tecnica suporte TI computador atendente' },
      ],
    },
    {
      id: 'simbolos',
      icon: '❤️',
      label: 'Corações & Símbolos',
      items: [
        { char: '❤️', k: 'coracao amor vermelho heart' },
        { char: '💜', k: 'coracao roxo jc informatica' },
        { char: '💙', k: 'coracao azul jc' },
        { char: '💚', k: 'coracao verde whatsapp' },
        { char: '🧡', k: 'coracao laranja' },
        { char: '💛', k: 'coracao amarelo' },
        { char: '🤍', k: 'coracao branco' },
        { char: '🖤', k: 'coracao preto' },
        { char: '💔', k: 'coracao partido' },
        { char: '✨', k: 'brilho novo destaque especial' },
        { char: '🔥', k: 'fogo promocao top quente' },
        { char: '⭐', k: 'estrela avaliacao favorito' },
        { char: '🌟', k: 'estrela brilhante' },
        { char: '💯', k: 'cem por cento perfeito nota 10' },
        { char: '✅', k: 'check ok confirmado concluido resolvido' },
        { char: '☑️', k: 'check marcado feito' },
        { char: '❌', k: 'erro cancelar nao incorreto' },
        { char: '⚠️', k: 'aviso alerta atencao cuidado' },
        { char: '❗', k: 'exclamacao importante urgente' },
        { char: '❓', k: 'duvida pergunta interrogacao' },
        { char: 'ℹ️', k: 'informacao detalhe' },
        { char: '🔔', k: 'notificacao sino aviso' },
        { char: '📌', k: 'fixar pin importante' },
        { char: '📍', k: 'localizacao endereco mapa' },
        { char: '🔒', k: 'seguranca cadeado fechado senha' },
        { char: '🔓', k: 'desbloqueado aberto' },
        { char: '⚡', k: 'rapido energia flash resposta' },
        { char: '🎯', k: 'alvo meta foco objetivo' },
        { char: '🎉', k: 'festa parabens comemoracao' },
        { char: '🎊', k: 'confete festa' },
      ],
    },
    {
      id: 'trabalho',
      icon: '💻',
      label: 'Trabalho & Tecnologia',
      items: [
        { char: '💻', k: 'notebook computador pc informatica' },
        { char: '🖥️', k: 'desktop monitor computador tela' },
        { char: '🖨️', k: 'impressora imprimir' },
        { char: '⌨️', k: 'teclado' },
        { char: '🖱️', k: 'mouse' },
        { char: '📱', k: 'celular smartphone whatsapp telefone' },
        { char: '📞', k: 'telefone ligacao atendimento' },
        { char: '🎧', k: 'fone suporte atendimento audio' },
        { char: '🎤', k: 'microfone audio voz gravacao' },
        { char: '📷', k: 'camera foto imagem' },
        { char: '🎥', k: 'video gravar' },
        { char: '🔋', k: 'bateria carga' },
        { char: '🔌', k: 'tomada cabo energia' },
        { char: '🛠️', k: 'ferramentas manutencao conserto suporte tecnico' },
        { char: '🔧', k: 'chave ajuste reparo' },
        { char: '⚙️', k: 'configuracao sistema engrenagem' },
        { char: '📄', k: 'documento arquivo pdf nota fiscal' },
        { char: '📑', k: 'documentos contrato' },
        { char: '📊', k: 'grafico relatorio dados' },
        { char: '📎', k: 'clipe anexo arquivo' },
        { char: '📅', k: 'calendario data agendamento horario' },
        { char: '⏰', k: 'relogio prazo horario lembrete' },
        { char: '⏳', k: 'aguardando tempo ampulheta' },
        { char: '📧', k: 'email correio mensagem' },
        { char: '📦', k: 'pacote entrega encomenda pedido' },
        { char: '🧾', k: 'recibo boleto comprovante nota' },
        { char: '💳', k: 'cartao pagamento credito debito' },
        { char: '💰', k: 'dinheiro valor preco orcamento pix' },
        { char: '💵', k: 'dinheiro pagamento' },
        { char: '🏢', k: 'empresa loja escritorio' },
      ],
    },
    {
      id: 'objetos',
      icon: '☕',
      label: 'Dia a Dia & Comida',
      items: [
        { char: '☕', k: 'cafe bom dia pausa' },
        { char: '🍕', k: 'pizza comida' },
        { char: '🍔', k: 'hamburguer lanche' },
        { char: '🎂', k: 'bolo aniversario parabens' },
        { char: '🎁', k: 'presente brinde' },
        { char: '🏆', k: 'trofeu premio vencedor' },
        { char: '🚗', k: 'carro entrega visita' },
        { char: '🚚', k: 'caminhao frete transporte entrega' },
        { char: '🏍️', k: 'moto motoboy entrega rapida' },
        { char: '✈️', k: 'aviao viagem' },
        { char: '🏠', k: 'casa endereco residencia' },
        { char: '☀️', k: 'sol bom dia clima' },
        { char: '🌙', k: 'lua boa noite' },
        { char: '🌧️', k: 'chuva tempo' },
        { char: '🌈', k: 'arco iris' },
        { char: '💐', k: 'flores parabens' },
        { char: '🌱', k: 'planta crescimento' },
        { char: '🚀', k: 'foguete rapido lancamento crescimento' },
      ],
    },
  ];

  const ALL_ITEMS = CATEGORIES.slice(1).flatMap((c) => c.items);

  function normalizeText(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
  }

  function escapeHtml(t) {
    if (global.chatHelpers && typeof global.chatHelpers.escapeHtml === 'function') {
      return global.chatHelpers.escapeHtml(t);
    }
    return String(t == null ? '' : t)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const emojiPicker = {
    _containerId: null,
    _onSelect: null,
    _activeCategory: 'rostos',
    _query: '',
    _recents: null,

    getRecents() {
      if (this._recents) return this._recents;
      try {
        const raw = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (Array.isArray(parsed) && parsed.length > 0) {
          this._recents = parsed.slice(0, 24);
          return this._recents;
        }
      } catch (e) { /* ignora */ }
      this._recents = [...DEFAULT_RECENTS];
      return this._recents;
    },

    _saveRecent(emoji) {
      const list = [emoji, ...this.getRecents().filter((e) => e !== emoji)].slice(0, 24);
      this._recents = list;
      try {
        if (global.localStorage) {
          global.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
        }
      } catch (e) { /* ignora */ }
    },

    search(query) {
      const q = normalizeText(query);
      if (!q) return ALL_ITEMS;
      const seen = new Set();
      return ALL_ITEMS.filter((item) => {
        if (seen.has(item.char)) return false;
        const hit = item.char.includes(q) || normalizeText(item.k).includes(q);
        if (hit) seen.add(item.char);
        return hit;
      });
    },

    mount(containerId, onSelect) {
      this._containerId = containerId;
      this._onSelect = typeof onSelect === 'function' ? onSelect : null;
      this.render();
    },

    setCategory(catId) {
      this._activeCategory = catId;
      this._query = '';
      this.render();
    },

    setQuery(val) {
      this._query = String(val || '');
      this.renderGridOnly();
    },

    select(emoji) {
      if (!emoji) return;
      this._saveRecent(emoji);
      if (this._onSelect) this._onSelect(emoji);
      if (this._activeCategory === 'recentes' && !this._query) {
        this.renderGridOnly();
      }
    },

    _getVisibleEmojis() {
      if (this._query.trim()) {
        return this.search(this._query).map((x) => x.char);
      }
      if (this._activeCategory === 'recentes') {
        return this.getRecents();
      }
      const cat = CATEGORIES.find((c) => c.id === this._activeCategory) || CATEGORIES[1];
      return cat.items.map((x) => x.char);
    },

    _renderGridHtml() {
      const emojis = this._getVisibleEmojis();
      if (!emojis.length) {
        return '<div class="col-span-8 py-6 text-center text-xs text-[#7c8394]">Nenhum emoji encontrado</div>';
      }
      return emojis.map((em) => (
        `<button type="button" class="emoji-btn" data-emoji="${escapeHtml(em)}" onclick="emojiPicker.select(this.getAttribute('data-emoji'))">${escapeHtml(em)}</button>`
      )).join('');
    },

    renderGridOnly() {
      const grid = document.getElementById('emojiPickerGrid');
      if (grid) {
        grid.innerHTML = this._renderGridHtml();
      }
    },

    render() {
      const container = document.getElementById(this._containerId);
      if (!container) return;

      const tabsHtml = CATEGORIES.map((c) => {
        const active = !this._query && this._activeCategory === c.id;
        return `<button type="button" title="${escapeHtml(c.label)}" class="emoji-tab ${active ? 'active' : ''}" onclick="emojiPicker.setCategory('${escapeHtml(c.id)}')">${escapeHtml(c.icon)}</button>`;
      }).join('');

      container.innerHTML = `
        <div class="emoji-picker-box">
          <div class="p-2 border-b border-white/[0.08]">
            <input type="text" id="emojiSearchInput" value="${escapeHtml(this._query)}" placeholder="Buscar emoji…" class="field text-xs py-1.5 px-2.5" oninput="emojiPicker.setQuery(this.value)">
          </div>
          <div class="flex items-center justify-between px-1.5 py-1 border-b border-white/[0.08] bg-white/[0.02]">
            ${tabsHtml}
          </div>
          <div id="emojiPickerGrid" class="emoji-grid p-2 overflow-y-auto">
            ${this._renderGridHtml()}
          </div>
        </div>
      `;
    },
  };

  global.emojiPicker = emojiPicker;
})(window);
