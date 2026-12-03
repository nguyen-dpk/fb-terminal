// FB Terminal: a terminal over facebook.com/messages.
//   ls            list chats
//   cd <n|name>   open a chat with its history (type + Enter sends, Esc leaves)
//   clear         clear the screen
//   help
// It reads the Messenger page that's already open in your browser and types into
// Messenger's own message box. Nothing is sent anywhere else.

(() => {
  const HISTORY_TARGET = 40; // on cd, load at least this many messages if the chat has them

  const S = {
    enabled: true,
    chat: null,            // { href, name }
    lastList: [],
    view: null,            // <div> holding the current chat transcript
    viewSig: "",           // skip re-render when nothing changed
    hidden: new WeakSet(), // rows hidden by `clear`
    observer: null,
    sending: false,        // true only while Messenger's box has focus (a split second)
    sendChain: Promise.resolve(),
    heldKeys: "",          // keys you typed during that split second
    heldEnter: false,
    loadingOlder: false,
    noOlder: false,
    history: [],
    hIdx: 0,
    art: new Map(),        // `${cols}|${src}` -> ascii string (or error line)
    artJobs: new Set(),
    pasted: new Map(),     // image number -> File, waiting to be sent
    pasteNo: 0,
    items: [],             // last transcript items (for /cite)
    citing: false,         // cite mode: picking a message with arrows
    citeIdx: -1,
    citeTarget: null,      // { el, author, preview } chosen with /cite
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function waitFor(fn, timeout = 8000, every = 120) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(every);
    }
    return null;
  }
  const norm = s => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");

  // ------------------------------------------------------------------ UI
  const STYLE = `
    :host { all: initial; }
    .term { position: fixed; inset: 0; background: #0c0c0c; color: #cccccc;
            font: 13px/1.45 Menlo, Consolas, "SF Mono", monospace; padding: 10px 14px;
            box-sizing: border-box; overflow-y: auto; cursor: text; }
    .term::-webkit-scrollbar { width: 10px; }
    .term::-webkit-scrollbar-thumb { background: #333; }
    .notes div { color: #6e7681; white-space: pre-wrap; }
    .out div.item { min-height: 0; }
    .item.sel { background: #264f78; outline: 1px solid #3b8eea; }
    .link { color: #3b8eea; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
    .link:hover { color: #6cb6ff; }
    .out div { white-space: pre-wrap; word-break: break-word; min-height: 1.45em; }
    .line { display: flex; }
    .prompt { color: #23d18b; white-space: pre; }
    .prompt b { color: #3b8eea; font-weight: normal; }
    input { flex: 1; background: transparent; border: 0; outline: 0; padding: 0; margin: 0;
            color: #e5e5e5; font: inherit; caret-color: #e5e5e5; }
    .dim { color: #6e7681; } .quote { color: #7d8590; font-style: italic; } .err { color: #f14c4c; }
    .me { color: #3b8eea; } .them { color: #e5c07b; } .unread { color: #23d18b; }
    .out div.art { white-space: pre; line-height: 1; color: #b0b0b0; word-break: normal; }
  `;

  let host, term, out, notes, input, promptEl;
  function buildUI() {
    host = document.createElement("div");
    host.id = "fb-terminal";
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:block;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `<style>${STYLE}</style>
      <div class="term"><div class="out"></div><div class="notes"></div>
      <div class="line"><span class="prompt"></span><input spellcheck="false" autocomplete="off" autocapitalize="off"></div></div>`;
    term = shadow.querySelector(".term");
    out = shadow.querySelector(".out");
    notes = shadow.querySelector(".notes");
    input = shadow.querySelector("input");
    promptEl = shadow.querySelector(".prompt");
    term.addEventListener("click", e => {
      const link = e.target.closest && e.target.closest(".link");
      if (!link || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      e.stopPropagation();
      window.open(link.dataset.url, "_blank", "noopener");
    });
    term.addEventListener("mouseup", () => { if (!String(shadow.getSelection?.() || "")) input.focus(); });
    // Scrolling to the top of a chat loads older messages.
    term.addEventListener("scroll", () => { if (term.scrollTop < 5) loadOlderIntoView(); });
    term.addEventListener("wheel", e => { if (e.deltaY < 0 && term.scrollTop < 5) loadOlderIntoView(); });
    document.documentElement.append(host);
    setPrompt();
  }

  function line(text, cls) {
    const el = document.createElement("div");
    el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }

  // A transcript line with web links made clickable (Cmd/Ctrl + click opens them).
  const URL_RE = /\b((?:https?:\/\/|www\.)[^\s<>"']+[^\s<>"'.,;:!?)\]}])/gi;
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  function textLine(text) {
    const el = document.createElement("div");
    let last = 0;
    for (const m of text.matchAll(URL_RE)) {
      if (m.index > last) el.append(text.slice(last, m.index));
      const a = document.createElement("span");
      a.className = "link";
      a.textContent = m[0];
      a.dataset.url = /^www\./i.test(m[0]) ? `https://${m[0]}` : m[0];
      a.title = `${IS_MAC ? "Cmd" : "Ctrl"}+click to open in a new tab`;
      el.append(a);
      last = m.index + m[0].length;
    }
    if (last < text.length) el.append(text.slice(last));
    return el;
  }

  const atBottom = () => term.scrollHeight - term.scrollTop - term.clientHeight < 60;

  function print(text, cls) {
    const stick = atBottom();
    const el = line(text, cls);
    out.append(el);
    if (stick) term.scrollTop = term.scrollHeight;
    return el;
  }

  // Temporary notes above the input line (pasted images, upload progress).
  function note(text) {
    notes.append(line(text));
    term.scrollTop = term.scrollHeight;
  }
  const clearNotes = () => notes.replaceChildren();

  function clearScreen() {
    out.innerHTML = "";
    if (S.chat) {
      getRows().forEach(r => S.hidden.add(r)); // keep the cleared messages hidden
      S.view = document.createElement("div");
      out.append(S.view);
      S.viewSig = "";
    }
  }

  function setPrompt() {
    const dir = S.chat ? `~/chats/${S.chat.name.toLowerCase().replace(/\s+/g, "_")}` : "~";
    promptEl.innerHTML = "";
    promptEl.append("you@facebook:");
    const b = document.createElement("b");
    b.textContent = dir;
    promptEl.append(b, "$ ");
  }

  function echo(cmd) {
    const el = print("");
    el.append(promptEl.cloneNode(true), cmd);
  }

  function setVisible(on) {
    S.enabled = on;
    host.style.display = on ? "block" : "none";
    if (on) input.focus();
    disguiseHead();
  }

  // ------------------------------------------------------------- reading
  // Status / accessibility labels Facebook puts inside chat links (EN + VI).
  const NOT_A_NAME = /^(active( now)?\b|active \d|online|offline|đang hoạt động|hoạt động|trực tuyến|ngoại tuyến|unread|chưa đọc|tin nhắn chưa đọc|đã xem|seen|delivered|đã gửi|sent|muted|đã tắt thông báo)/i;

  function getChats() {
    const seen = new Set();
    const chats = [];
    document.querySelectorAll('a[href*="/messages/"][href*="/t/"]').forEach(a => {
      const href = a.getAttribute("href");
      if (seen.has(href)) return;
      const lines = (a.innerText || "").split("\n").map(s => s.trim())
        .filter(l => l && !NOT_A_NAME.test(l) && !/^[·•]$/.test(l));
      // Prefer the first visible span that isn't a status label as the name.
      const nameEl = [...a.querySelectorAll('span[dir="auto"]')]
        .find(el => { const t = el.innerText.trim(); return t && !NOT_A_NAME.test(t); });
      const name = (nameEl && nameEl.innerText.trim().split("\n")[0]) || lines[0];
      if (!name) return;
      seen.add(href);
      const unread = !!nameEl && Number(getComputedStyle(nameEl).fontWeight) >= 600;
      const preview = lines.filter(l => l !== name).join(" ").replace(/\s+/g, " ");
      chats.push({ href, name, preview, unread });
    });
    return chats;
  }

  // The conversation's message list. Facebook uses role="log" (older layouts:
  // role="grid" with rows). Pick the one outside the chat list with most content.
  function getGrid() {
    let best = null;
    let bestScore = 0;
    document.querySelectorAll('[role="log"], [role="grid"]').forEach(g => {
      if (g.closest('[role="navigation"]') || (host && host.contains(g))) return;
      const score = g.querySelectorAll('[dir="auto"], img').length + (g.getAttribute("role") === "log" ? 1 : 0);
      if (score > bestScore) { best = g; bestScore = score; }
    });
    return best;
  }

  // Content pieces of the conversation, in page order: outermost text blocks
  // (dir="auto"), pictures and videos. Doesn't depend on Facebook's row markup.
  function getRows() {
    const log = getGrid();
    if (!log) return [];
    return [...log.querySelectorAll('[dir="auto"], img, video')].filter(el => {
      if (el.matches('[dir="auto"]')) {
        const outer = el.parentElement && el.parentElement.closest('[dir="auto"]');
        if (outer && log.contains(outer)) return false; // nested inside another text block
      }
      return true;
    });
  }

  // Area to watch for changes: the conversation pane around the message list.
  function getMain() {
    const grid = getGrid();
    if (!grid) return document.querySelector('[role="main"]');
    return grid.closest('[role="main"]') || grid.parentElement || grid;
  }

  function getComposer() {
    const boxes = [...document.querySelectorAll('div[role="textbox"][contenteditable="true"]')]
      .filter(b => !b.closest('[role="navigation"]'));
    const main = getMain();
    return boxes.find(b => main && main.contains(b)) || boxes[boxes.length - 1] || null;
  }

  // Messenger's own scrolling message list (scrolling it up loads older messages)
  function getScroller() {
    let el = getGrid();
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 10) {
        const oy = getComputedStyle(el).overflowY;
        if (oy === "auto" || oy === "scroll") return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  // Turn the content pieces into transcript items using where they sit:
  //   right of centre = you, left = them, centred small text = time/date line,
  //   small text on the left = a sender name (group chats).
  // "Lan replied to you" / "Bạn đã trả lời Lan" -> { replier, author } ("you" = you)
  const SELF_WORDS = /^(yourself|themself|themselves|himself|herself|chính mình|bản thân|mình)$/i;
  function parseReply(text) {
    if (text.length > 80 || text.includes("\n")) return null;
    const m = text.match(/^(.+?) replied to (.+)$/i) || text.match(/^(.+?) đã trả lời (.+)$/i);
    if (!m) return null;
    const who = s => (/^(you|bạn)$/i.test(s.trim()) ? "you" : s.trim());
    const replier = who(m[1]);
    const target = m[2].trim();
    return { replier, author: SELF_WORDS.test(target) ? replier : who(target) };
  }

  function readItems() {
    const log = getGrid();
    if (!log) return [];
    const lr = log.getBoundingClientRect();
    const mid = lr.left + lr.width / 2;
    const band = lr.width * 0.08;
    const items = [];
    let pendingName = null;
    let themName = null;
    let reply = null; // { side, author, quote } between a reply label and the reply itself

    const sameSide = side => !reply || reply.side === "center" || side === "center" || side === reply.side;
    const push = (me, fields) => {
      if (!me && pendingName) { themName = pendingName; pendingName = null; }
      const item = { me, sender: me ? "you" : (themName || S.chat.name), texts: [], images: [], video: false, ...fields };
      if (reply && reply.quote !== null && sameSide(me ? "me" : "them")) item.quote = { author: reply.author, text: reply.quote };
      reply = null;
      items.push(item);
    };

    for (const el of getRows()) {
      if (S.hidden.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 3 || r.height < 3) continue; // screen-reader-only text
      const center = r.left + r.width / 2;
      const side = center > mid + band ? "me" : center < mid - band ? "them" : "center";
      const tag = el.tagName;

      if (tag === "IMG" || tag === "VIDEO") {
        // a photo being replied to (shown as a small thumbnail above the reply)
        if (reply && reply.quote === null && sameSide(side) && r.width >= 16) { reply.quote = "[photo]"; continue; }
        if (r.width < 60 || r.height < 60) continue; // avatars, emoji, reactions
        if (side === "center") continue;
        push(side === "me", tag === "IMG" ? { images: [el.currentSrc || el.src], el } : { video: true, el });
        continue;
      }

      const text = (el.innerText || "").trim();
      if (!text) continue;

      // Reply label: remember who's being quoted; the next block is the quote.
      const rp = parseReply(text);
      if (rp) {
        reply = { side, author: rp.author, quote: null };
        if (rp.replier !== "you") pendingName = rp.replier; // also tells us the sender's name
        continue;
      }
      if (reply && reply.quote === null && sameSide(side)) { reply.quote = text; continue; }

      const size = parseFloat(getComputedStyle(el).fontSize) || 15;
      if (size < 14) {
        if (side === "center") { items.push({ meta: text }); pendingName = null; }
        else if (side === "them" && text.length < 40 && !text.includes("\n")) pendingName = text;
        continue; // "Seen", "Sent", reaction counts...
      }
      if (side === "center" && text.length < 40) { items.push({ meta: text }); continue; }
      push(side === "me", { texts: [text], el });
    }
    return items;
  }

  // ------------------------------------------------------------- chat view
  // Rebuilds the transcript from the messages currently on the page. Cheap:
  // skipped entirely when nothing changed.
  function renderChat() {
    if (!S.chat || !S.view) return;
    const cols = artCols();
    const items = readItems();
    S.items = items;
    const sig = JSON.stringify(items, (k, v) => (k === "el" ? undefined : v)) + "|" + items.reduce((n, it) =>
      n + (it.images || []).filter(src => S.art.has(`${cols}|${src}`)).length, 0);
    if (sig === S.viewSig) return;
    S.viewSig = sig;

    const stick = atBottom();
    const fromBottom = term.scrollHeight - term.scrollTop;
    const frag = document.createDocumentFragment();
    if (S.noOlder) frag.append(line("-- start of chat --", "dim"));
    let lastSender = null;
    items.forEach((item, idx) => {
      if (item.meta) {
        frag.append(line(`-- ${item.meta} --`, "dim"));
        lastSender = null;
        return;
      }
      if (item.sender !== lastSender) {
        if (lastSender !== null) frag.append(line(""));
        frag.append(line(`# ${item.sender}`, item.me ? "me" : "them"));
        lastSender = item.sender;
      }
      const box = document.createElement("div");
      box.className = "item";
      box.dataset.idx = idx;
      if (item.quote) {
        box.append(line(`  ┌ # ${item.quote.author}`, "quote"));
        item.quote.text.split("\n").forEach(l => box.append(line(`  │ ${l}`, "quote")));
      }
      item.texts.forEach(t => t.split("\n").forEach(l => box.append(textLine(`  ${l}`))));
      item.images.forEach(src => box.append(artLine(src, cols)));
      if (item.video) box.append(line("  [video]", "dim"));
      frag.append(box);
    });
    S.view.replaceChildren(frag);
    if (S.citing) showCiteSel(false);
    // stay at the bottom, or keep your place while older messages appear above
    term.scrollTop = stick ? term.scrollHeight : term.scrollHeight - fromBottom;
  }

  function watchChat() {
    if (S.observer) S.observer.disconnect();
    const main = getMain();
    if (!main) return;
    let timer = null;
    S.observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(renderChat, 100);
    });
    S.observer.observe(main, { childList: true, subtree: true, characterData: true });
  }

  // Scroll Messenger's list to the top so it fetches older messages.
  async function loadOlder() {
    const scroller = await waitFor(getScroller, 1000, 80);
    if (!scroller) return false;
    const before = getRows().length;
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    const grew = await waitFor(() => getRows().length > before, 1800, 60);
    return !!grew;
  }

  async function loadOlderIntoView() {
    if (!S.chat || S.loadingOlder || S.noOlder) return;
    S.loadingOlder = true;
    const chat = S.chat;
    const grew = await loadOlder();
    if (S.chat === chat) {
      if (!grew) S.noOlder = true;
      S.viewSig = "";
      renderChat();
    }
    S.loadingOlder = false;
  }

  // ------------------------------------------------------------- images
  const artCols = () => Math.max(20, Math.min(60, Math.floor(term.clientWidth / 7.8) - 4));

  function artLine(src, cols) {
    const key = `${cols}|${src}`;
    const art = S.art.get(key);
    if (art !== undefined) return art.startsWith("[image")
      ? line(`  ${art}`, "err")
      : line(art, "art");
    if (!S.artJobs.has(key)) {
      S.artJobs.add(key);
      const job = src.startsWith("blob:") || src.startsWith("data:")
        ? fetch(src).then(r => r.blob()).then(b => FBT_ASCII.fromBlob(b, cols))
        : new Promise((resolve, reject) =>
            chrome.runtime.sendMessage({ type: "ascii", url: src, cols }, res =>
              res && res.art ? resolve(res.art) : reject(new Error(res ? res.error : "no reply"))));
      job.then(a => S.art.set(key, a), e => S.art.set(key, `[image: ${e.message}]`))
        .finally(() => { S.artJobs.delete(key); renderChat(); });
    }
    return line("  [image loading...]", "dim");
  }

  // ------------------------------------------------------------- commands
  function cmdHelp() {
    [
      "commands:",
      "  ls            list chats",
      "  cd <n|name>   open a chat (number from ls, or part of the name)",
      "  clear         clear the screen",
      "  help          this list",
      "  debug         page check (send this to whoever helps you)",
      "",
      "inside a chat:",
      "  type + Enter  send a message",
      "  /cite         pick a message (↑/↓, Enter) to reply to it",
      "  Cmd+V image   attach it as [Image #1], sent with the next Enter",
      "  Cmd/Ctrl+click a link   open it in a new tab",
      "  scroll up     load older messages",
      "  Esc           leave the chat",
      "  clear         clear the screen (send \\clear to send the word itself)",
      "",
      "Ctrl+`          hide / show the terminal (shows normal Facebook)",
    ].forEach(l => print(l, l.startsWith(" ") ? "" : "dim"));
  }

  // Page structure report (counts and labels only, no message text).
  function cmdDebug() {
    const lbl = el => (el.getAttribute("aria-label") || "").slice(0, 50);
    print(`path: ${location.pathname}`);
    print(`role=main: ${document.querySelectorAll('[role="main"]').length}   role=navigation: ${document.querySelectorAll('[role="navigation"]').length}`);
    print(`chat links: ${getChats().length}`);
    const lists = document.querySelectorAll('[role="grid"], [role="log"], [role="list"], [role="feed"]');
    print(`lists on page: ${lists.length}`);
    lists.forEach((g, i) => {
      print(`  [${i}] role=${g.getAttribute("role")} inNav=${!!g.closest('[role="navigation"]')} inMain=${!!g.closest('[role="main"]')} rows=${g.querySelectorAll('[role="row"]').length} cells=${g.querySelectorAll('[role="gridcell"]').length} listitems=${g.querySelectorAll('[role="listitem"]').length} label="${lbl(g)}"`);
    });
    const grid = getGrid();
    print(`chosen list: ${grid ? `role=${grid.getAttribute("role")} label="${lbl(grid)}"` : "NONE"}`);
    const pieces = getRows();
    print(`content pieces: ${pieces.length}`);
    if (grid) {
      const saveChat = S.chat;
      if (!S.chat) S.chat = { name: "?" };
      const items = readItems();
      S.chat = saveChat;
      const msgs = items.filter(i => !i.meta);
      print(`  messages=${msgs.length} (you=${msgs.filter(i => i.me).length}, them=${msgs.filter(i => !i.me).length}) images=${msgs.reduce((n, i) => n + i.images.length, 0)} time lines=${items.length - msgs.length}`);
      const sizes = {};
      pieces.forEach(el => { if (el.matches('[dir="auto"]')) { const f = Math.round(parseFloat(getComputedStyle(el).fontSize)); sizes[f] = (sizes[f] || 0) + 1; } });
      print(`  text sizes: ${Object.entries(sizes).map(([k, v]) => `${k}px×${v}`).join(" ")}`);
    }
    print(`dir=auto (divs/spans) in page: ${document.querySelectorAll('div[dir="auto"]').length}/${document.querySelectorAll('span[dir="auto"]').length}`);
    const sc = getScroller();
    print(`scroller: ${sc ? `yes (${sc.scrollHeight}/${sc.clientHeight})` : "NONE"}`);
    print(`message box: ${getComposer() ? "yes" : "NONE"}`);
  }

  function cmdLs() {
    const chats = getChats();
    S.lastList = chats;
    if (!chats.length) {
      print("no chats loaded yet, try again in a second", "err");
      return;
    }
    chats.forEach((c, i) => {
      const n = String(i + 1).padStart(3);
      const name = c.name.length > 26 ? `${c.name.slice(0, 25)}…` : c.name.padEnd(26);
      const prev = c.preview.length > 50 ? `${c.preview.slice(0, 49)}…` : c.preview;
      print(`${n} ${c.unread ? "*" : " "} ${name} ${prev}`, c.unread ? "unread" : "");
    });
  }

  async function cmdCd(arg) {
    if (!arg) return print("usage: cd <number|name>", "err");
    if (arg === "..") return leaveChat();
    const list = S.lastList.length ? S.lastList : getChats();
    let chat = /^\d+$/.test(arg) ? list[Number(arg) - 1] : null;
    if (!chat) chat = list.find(c => norm(c.name).includes(norm(arg)));
    if (!chat) return print(`cd: no such chat: ${arg}  (run ls)`, "err");

    if (S.chat) leaveChat(true);
    const path = new URL(chat.href, location.origin).pathname;
    if (location.pathname !== path) {
      const link = document.querySelector(`a[href="${CSS.escape(chat.href)}"]`);
      if (!link) return print("cd: chat link disappeared, run ls again", "err");
      link.click(); // Messenger's own navigation
    }
    const me = { href: chat.href, name: chat.name };
    S.chat = me;
    S.hidden = new WeakSet();
    S.noOlder = false;
    S.viewSig = "";
    setPrompt();
    print(`── ${chat.name} ──  (Esc to leave, scroll up for older)`, "dim");
    S.view = document.createElement("div");
    out.append(S.view);
    const status = print("loading...", "dim");

    // 1) Show whatever Messenger already has, as soon as it's there.
    await waitFor(() => location.pathname === path && getRows().length > 0, 10000, 50);
    if (S.chat !== me) return;
    status.remove();
    renderChat();
    term.scrollTop = term.scrollHeight;
    watchChat(); // new and older messages appear by themselves from here on
    input.focus();

    // 2) In the background, pull in older messages; they appear above while you read.
    //    First let Messenger finish drawing its first batch (until it stops growing).
    S.loadingOlder = true;
    try {
      let last = -1, still = 0;
      await waitFor(() => {
        const n = getRows().length;
        still = n === last ? still + 1 : 0;
        last = n;
        return still >= 3;
      }, 2000, 80);
      for (let i = 0; i < 6 && S.chat === me && readItems().filter(it => !it.meta).length < HISTORY_TARGET; i++) {
        if (!(await loadOlder())) { if (S.chat === me) S.noOlder = true; break; }
      }
    } finally {
      S.loadingOlder = false;
    }
    if (S.chat !== me) return;
    const sc = getScroller();
    if (sc) sc.scrollTop = sc.scrollHeight; // Messenger back to newest, like normal
    S.viewSig = "";
    renderChat();
  }

  function leaveChat(quiet) {
    if (!S.chat) return;
    if (S.observer) S.observer.disconnect();
    S.observer = null;
    if (!quiet) print(`exit ${S.chat.name}`, "dim");
    S.chat = null;
    S.view = null;
    S.pasted.clear();
    S.pasteNo = 0;
    S.citing = false;
    S.citeTarget = null;
    clearNotes();
    setPrompt();
  }

  // ---------- /cite: pick a message with ↑/↓, then reply to it ----------
  const citable = () => S.items.map((it, i) => (it.meta ? -1 : i)).filter(i => i >= 0);

  function showCiteSel(scroll) {
    S.view.querySelectorAll(".item.sel").forEach(el => el.classList.remove("sel"));
    const box = S.view.querySelector(`.item[data-idx="${S.citeIdx}"]`);
    if (!box) return;
    box.classList.add("sel");
    if (scroll) box.scrollIntoView({ block: "nearest" });
  }

  function startCite() {
    const list = citable();
    if (!list.length) return note("cite: no messages to cite yet");
    S.citing = true;
    S.citeIdx = list[list.length - 1];
    clearNotes();
    note("  cite: ↑/↓ choose a message, Enter to select, Esc to cancel");
    showCiteSel(true);
  }

  function moveCite(dir) {
    const list = citable();
    const at = Math.max(0, list.indexOf(S.citeIdx));
    S.citeIdx = list[Math.min(list.length - 1, Math.max(0, at + dir))];
    showCiteSel(true);
  }

  function endCite() {
    S.citing = false;
    S.view && S.view.querySelectorAll(".item.sel").forEach(el => el.classList.remove("sel"));
    clearNotes();
    term.scrollTop = term.scrollHeight;
  }

  function chooseCite() {
    const item = S.items[S.citeIdx];
    endCite();
    if (!item || item.meta) return;
    const preview = (item.texts[0] || (item.images.length ? "[photo]" : "[video]")).replace(/\s+/g, " ");
    S.citeTarget = { el: item.el, author: item.sender, preview };
    note(`  ↳ replying to # ${item.sender}: ${preview.length > 60 ? preview.slice(0, 59) + "…" : preview}`);
    if (!input.value.includes("[cited message]")) input.value = `[cited message] ${input.value}`;
    input.selectionStart = input.selectionEnd = input.value.length;
  }

  // Make Messenger show its hover actions on the message, then click "Reply".
  async function clickReply(el) {
    if (!el || !el.isConnected) return false;
    const log = getGrid();
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (let n = el, i = 0; n && n !== log && i < 12; n = n.parentElement, i++) {
      ["pointerover", "mouseover", "mousemove"].forEach(t => n.dispatchEvent(new MouseEvent(t, opts)));
      ["pointerenter", "mouseenter"].forEach(t => n.dispatchEvent(new MouseEvent(t, { ...opts, bubbles: false })));
    }
    const isReply = b => /^(reply|trả lời)\b/i.test((b.getAttribute("aria-label") || "").trim());
    const find = () => {
      // closest container around this message that has a Reply button = this message's row
      for (let a = el, i = 0; a && a !== document.body && i < 14; a = a.parentElement, i++) {
        const b = [...a.querySelectorAll('[role="button"][aria-label], button[aria-label]')].find(isReply);
        if (b) return b;
        if (a === log) break;
      }
      return null;
    };
    const btn = await waitFor(find, 1500, 60);
    if (!btn) return false;
    btn.click();
    await sleep(250);
    return true;
  }

  // Attachment previews Messenger shows above its message box (not in the chat log).
  function previewCount() {
    const main = getMain();
    const log = getGrid();
    if (!main) return 0;
    return [...main.querySelectorAll('img, [style*="blob:"]')].filter(el =>
      !(log && log.contains(el)) && /^(blob:|data:)/.test(el.currentSrc || el.src || "") ||
      /blob:/.test(el.getAttribute("style") || "")).length;
  }

  // Hand image files to Messenger: first as a paste (like Cmd+V into its box),
  // then, if no preview shows up, through its hidden file picker.
  async function attachImages(box, files) {
    const before = previewCount();
    const dt = new DataTransfer();
    files.forEach(f => dt.items.add(f));
    box.focus();
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    if (await waitFor(() => previewCount() > before, 2500)) return true;
    const main = getMain();
    const inputs = [...(main || document).querySelectorAll('input[type="file"]')];
    const picker = inputs.find(i => /image/.test(i.accept || "")) || inputs[0];
    if (!picker) return false;
    picker.files = dt.files;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    return !!(await waitFor(() => previewCount() > before, 3000));
  }

  // Messages go out one at a time, in order.
  function queueSend(text, files, citeEl) {
    S.sendChain = S.sendChain.then(() => sendMessage(text, files, citeEl)).catch(() => {});
    return S.sendChain;
  }

  // Give focus back to the terminal, plus anything typed while it was away.
  function returnFocus() {
    S.sending = false;
    input.focus();
    if (S.heldKeys) {
      input.value += S.heldKeys;
      S.heldKeys = "";
    }
    if (S.heldEnter) {
      S.heldEnter = false;
      submitInput();
    }
  }

  async function sendMessage(text, files = [], citeEl = null) {
    const box = getComposer();
    if (!box) { note("send: can't find Messenger's message box (Ctrl+` to look)"); return; }
    let error = null;
    S.sending = true;
    try {
      box.focus();
      document.execCommand("selectAll", false);
      document.execCommand("delete", false);
      if (citeEl && !(await clickReply(citeEl))) {
        error = "cite: couldn't find Messenger's Reply button for that message; sent without the quote";
      }
      if (files.length) {
        note(`  uploading ${files.length} image${files.length > 1 ? "s" : ""}...`);
        if (!(await attachImages(box, files))) {
          error = "send: Messenger didn't take the image (Ctrl+` to look)";
          document.execCommand("selectAll", false);
          document.execCommand("delete", false);
        } else {
          await sleep(300);
        }
      }
      if (!error || error.startsWith("cite:")) {
        if (text) {
          box.focus();
          document.execCommand("insertText", false, text);
        }
        box.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true,
        }));
      }
    } finally {
      returnFocus(); // the terminal is yours again right away
    }
    if (error && !error.startsWith("cite:")) { clearNotes(); note(error); return; }

    // Check (without holding focus) that Messenger really sent it.
    const pending = () => box.isConnected && (box.innerText.trim() || (files.length && previewCount() > 0));
    if (await waitFor(() => !pending(), files.length ? 3000 : 1500, 100) === null) {
      const btn = document.querySelector(
        '[role="button"][aria-label*="Enter"], [role="button"][aria-label="Send"], [role="button"][aria-label="Gửi"]');
      if (btn) btn.click();
      if (await waitFor(() => !pending(), 1500, 100) === null) {
        error = error || "send: Messenger didn't accept the message (Ctrl+` to look)";
      }
    }
    clearNotes();
    if (error) note(error);
  }

  // "[Image #1] look at this" -> files for #1 + text "look at this"
  function takePasted(raw) {
    const files = [];
    const text = raw.replace(/\[Image #(\d+)\]/g, (m, n) => {
      const f = S.pasted.get(Number(n));
      if (f) files.push(f);
      return f ? "" : m;
    }).replace(/\s+/g, " ").trim();
    S.pasted.clear();
    S.pasteNo = 0;
    return { text, files };
  }

  async function run(raw) {
    const cmdLine = raw.trim();
    if (S.chat) {
      if (cmdLine === "clear") return clearScreen();
      if (cmdLine === "/cite") return startCite();
      let msg = raw.startsWith("\\") ? raw.slice(1) : raw;
      let citeEl = null;
      if (S.citeTarget && msg.includes("[cited message]")) {
        citeEl = S.citeTarget.el;
        msg = msg.replace("[cited message]", "");
      }
      S.citeTarget = null;
      const { text, files } = takePasted(msg);
      if (!text && !files.length) { clearNotes(); return; }
      clearNotes();
      return queueSend(text, files, citeEl);
    }
    echo(cmdLine);
    if (!cmdLine) return;
    const [cmd, ...rest] = cmdLine.split(/\s+/);
    const arg = rest.join(" ");
    switch (cmd) {
      case "ls": return cmdLs();
      case "cd": return cmdCd(arg);
      case "clear": return clearScreen();
      case "help": return cmdHelp();
      case "debug": return cmdDebug();
      default: print(`${cmd}: command not found (try help)`, "err");
    }
  }

  // ------------------------------------------------------------- keys & focus
  function submitInput() {
    const v = input.value;
    input.value = "";
    if (v.trim()) { S.history.push(v); S.hIdx = S.history.length; }
    run(v);
  }

  // Registered at document_start, before Facebook's own handlers, so Facebook's
  // shortcuts never see keys typed into the terminal.
  function onKey(e) {
    if (e.ctrlKey && (e.key === "`" || e.code === "Backquote")) {
      if (e.type === "keydown") chrome.storage.local.set({ enabled: !S.enabled });
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (!S.enabled || !input) return;
    if (S.sending) {
      if (!e.isTrusted) return; // our own Enter for Messenger
      // You typed while a message was being handed to Messenger: keep it for the terminal.
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type !== "keydown" || e.metaKey || e.ctrlKey) return;
      if (e.key === "Enter") S.heldEnter = true;
      else if (e.key === "Backspace") S.heldKeys = S.heldKeys.slice(0, -1);
      else if (e.key.length === 1) S.heldKeys += e.key;
      return;
    }
    e.stopImmediatePropagation();
    if (e.type !== "keydown") return;
    if (host.shadowRoot.activeElement !== input) input.focus();
    if (e.isComposing || e.keyCode === 229) return; // Vietnamese / IME typing in progress

    if (S.citing) {
      e.preventDefault();
      if (e.key === "ArrowUp") moveCite(-1);
      else if (e.key === "ArrowDown") moveCite(1);
      else if (e.key === "Enter") chooseCite();
      else if (e.key === "Escape") endCite();
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      submitInput();
    } else if (e.key === "Escape") {
      e.preventDefault();
      leaveChat();
    } else if (e.key === "ArrowUp" && (!S.chat || !input.value)) {
      e.preventDefault();
      if (S.hIdx > 0) input.value = S.history[--S.hIdx];
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      S.hIdx = Math.min(S.history.length, S.hIdx + 1);
      input.value = S.history[S.hIdx] || "";
    } else if (e.key === "PageUp") {
      e.preventDefault();
      term.scrollTop -= term.clientHeight * 0.9;
    } else if (e.key === "PageDown") {
      e.preventDefault();
      term.scrollTop += term.clientHeight * 0.9;
    } else if (e.key === "l" && e.ctrlKey) {
      e.preventDefault();
      clearScreen();
    }
  }
  ["keydown", "keypress", "keyup"].forEach(t => window.addEventListener(t, onKey, true));

  // Cmd+V with an image: add it as [Image #N] (sent with the next Enter).
  window.addEventListener("paste", e => {
    if (!S.enabled || S.sending || !input || e.composedPath()[0] !== input) return;
    e.stopImmediatePropagation(); // keep Facebook from grabbing the paste
    const files = [...(e.clipboardData ? e.clipboardData.files : [])].filter(f => f.type.startsWith("image/"));
    if (!files.length) return; // normal text paste
    e.preventDefault();
    if (!S.chat) return print("paste: open a chat first (cd <n>)", "err");
    let tags = "";
    for (const f of files) {
      const n = ++S.pasteNo;
      S.pasted.set(n, f);
      tags += `[Image #${n}] `;
      note(`  [Image #${n}] ${f.type.replace("image/", "")}, ${Math.max(1, Math.round(f.size / 1024))} KB — Enter to send, delete the tag to drop it`);
    }
    const at = input.selectionStart ?? input.value.length;
    input.value = input.value.slice(0, at) + tags + input.value.slice(input.selectionEnd ?? at);
    input.selectionStart = input.selectionEnd = at + tags.length;
  }, true);

  // Facebook focuses its own message box when a chat opens: take focus back.
  document.addEventListener("focusin", e => {
    if (S.enabled && !S.sending && host && e.target !== host) queueMicrotask(() => { if (!S.sending) input.focus(); });
  }, true);

  // ------------------------------------------------------------- tab title
  const TITLE = "bash — 80×24";
  const FAVICON = "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0c0c0c"/>' +
    '<path d="M8 11l6 5-6 5M16 22h8" stroke="#23d18b" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>');
  let realTitle = "";
  const realIcons = new Map();
  function disguiseHead() {
    if (!S.enabled) {
      if (document.title === TITLE && realTitle) document.title = realTitle;
      realIcons.forEach((href, l) => { l.href = href; });
      realIcons.clear();
      return;
    }
    if (document.title !== TITLE) { realTitle = document.title; document.title = TITLE; }
    document.querySelectorAll('link[rel~="icon"]').forEach(l => {
      if (l.href !== FAVICON) { realIcons.set(l, l.href); l.href = FAVICON; }
    });
  }
  function watchHead() {
    if (!document.head) return requestAnimationFrame(watchHead);
    new MutationObserver(disguiseHead).observe(document.head, {
      childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"],
    });
    disguiseHead();
  }

  // ------------------------------------------------------------- start
  buildUI();
  watchHead();
  setInterval(() => { if (!host.isConnected) document.documentElement.append(host); }, 2000);
  print("FB Terminal — type `help` for commands", "dim");
  chrome.storage.local.get({ enabled: true }, s => setVisible(s.enabled));
  chrome.storage.onChanged.addListener(c => { if (c.enabled) setVisible(c.enabled.newValue); });

  // Show the chat list once Messenger has loaded it.
  waitFor(() => getChats().length > 0, 15000).then(found => {
    if (!found || S.chat) return;
    echo("ls");
    cmdLs();
  });
})();
