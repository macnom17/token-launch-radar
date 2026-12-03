// Token Radar's dashboard (radar-2). It reads window.RADAR (written beside dashboard/ by main.ts)
// and renders the ranked board, a live-token view and a model view, with a per-protocol detail
// drawer. The page recomputes every row's implied value, odds and farm plan from the snapshot
// figures and the fitted parameters data.js carries, and says so in the detail view: the page's
// arithmetic and board.json's are the same. No network: every byte it shows is in data.js.
(function () {
  'use strict';

  var DATA = window.RADAR;
  if (!DATA) return;
  var M = DATA.model;
  var FIT = DATA.fit;
  var app = document.getElementById('board');
  var state = {
    q: '', category: 'all', chain: 'all', verdict: 'all', wl: false,
    tab: 'board', sort: 'implied', dir: -1, selected: null,
    sb: { growth: M.growth_weight, matFloor: M.maturity_floor, share: M.farmer_share }
  };

  var usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function fmtOdds(p) { return Math.round(p * 100) + '%'; }
  function round2(n) { return Math.round(n * 100) / 100; }
  function round4(n) { return Math.round(n * 1e4) / 1e4; }

  // The model, recomputed in the page: the fitted comps curve, the two bounded terms, the cohort
  // odds and the farm verdict, from the same constants and fitted parameters main.ts used.
  function growthMult(change, weight) {
    var pct = Math.min(M.growth_cap, Math.max(M.growth_floor, change === null || change === undefined ? 0 : change));
    return 1 + weight * (pct / 100);
  }
  function maturityMult(age, floor) {
    var a = age === null || age === undefined ? FIT.median_age_days : age;
    return floor + (Math.min(Math.max(a, 0), M.maturity_days) / M.maturity_days) * (1 - floor);
  }
  function impliedOf(row, sb) {
    var curve = Math.exp(FIT.alpha + FIT.beta * Math.log(Math.max(1, row.tvl_usd)));
    return Math.max(1, Math.round(curve * growthMult(row.change_7d, sb.growth) * maturityMult(row.age_days, sb.matFloor)));
  }
  function ageBand(age) {
    if (age === null || age === undefined) return 'unknown';
    if (age < 365) return 'under-1y';
    if (age < 1095) return '1-3y';
    return 'over-3y';
  }
  function oddsOf(row) {
    var cat = DATA.odds.by_category[row.category || 'Other'];
    if (cat === undefined) cat = DATA.odds.base_rate;
    var band = DATA.odds.by_age_band[ageBand(row.age_days)];
    var lo = function (p) { return Math.log(p / (1 - p)); };
    var combined = 1 / (1 + Math.exp(-((lo(cat) + lo(band)) / 2)));
    return Math.min(0.999, Math.max(0.001, combined));
  }
  function verdictOf(ev, cost) {
    if (ev >= M.verdict_worth_ratio * cost) return 'WORTH IT';
    if (ev >= cost) return 'MARGINAL';
    return 'SKIP';
  }
  function view(row) {
    var implied = impliedOf(row, state.sb);
    var ev = Math.round(row.launch_odds * implied * state.sb.share);
    return { implied: implied, ev: ev, verdict: verdictOf(ev, row.farm_cost_usd) };
  }
  function sandboxActive() {
    return state.sb.growth !== M.growth_weight || state.sb.matFloor !== M.maturity_floor || state.sb.share !== M.farmer_share;
  }

  // The farm plan is the same derivation main.ts writes to board.json: category, chains, TVL and age
  // decide the action, the capital, the hold and every cost and time. No name is special-cased.
  function chainOf(p) { return p.chains && p.chains.length > 0 ? p.chains[0] : 'its main chain'; }
  function isEth(p) { return p.chains && p.chains[0] === 'Ethereum'; }
  function capitalFor(p) {
    if (p.tvl_usd >= 5e9) return 250;
    if (p.tvl_usd >= 1e9) return 150;
    if (p.tvl_usd >= 1e8) return 100;
    return 50;
  }
  function holdDaysFor(age) {
    if (age === null || age === undefined) return 30;
    if (age < 180) return 60;
    if (age < 365) return 45;
    return 30;
  }
  function actionFor(p, capital, chain) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    if (c.indexOf('lend') >= 0 || c.indexOf('cdp') >= 0 || c.indexOf('collateral') >= 0) return 'Supply $' + capital + ' of USDC to ' + name + ' on ' + chain + ' and keep the position open.';
    if (c.indexOf('dex') >= 0 || c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0) return 'Provide $' + capital + ' of liquidity to ' + name + "'s main pool on " + chain + ' and keep the position open.';
    if (c.indexOf('bridge') >= 0) return 'Bridge $' + capital + ' of USDC to ' + chain + ' through ' + name + ' and use the bridged funds in its app.';
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return "Stake $" + capital + " of the chain's staking asset through " + name + ' and keep the receipt.';
    if (c.indexOf('perpetual') >= 0 || c.indexOf('derivative') >= 0) return 'Deposit $' + capital + ' of USDC as margin on ' + name + ' and open one small hedge.';
    if (c.indexOf('prediction') >= 0) return 'Fund $' + capital + ' and place one market position on ' + name + '.';
    if (c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0) return 'Deposit $' + capital + ' into a ' + name + ' vault on ' + chain + ' and keep the shares.';
    if (c.indexOf('stable') >= 0) return 'Mint or deposit $' + capital + ' of the stable asset through ' + name + ' on ' + chain + '.';
    if (c.indexOf('rwa') >= 0) return "Mint $" + capital + " of the protocol's yield asset on " + chain + ' and hold it.';
    if (c.indexOf('insurance') >= 0) return 'Buy $' + capital + ' of cover from ' + name + ' on ' + chain + ' and keep the policy.';
    return 'Deposit $' + capital + ' of USDC into ' + name + ' on ' + chain + ' and keep the position open.';
  }
  function stepText(step) {
    var s = step.text + ' Cost: ' + step.cost + '. Time: ' + step.time + '.';
    if (s.length > 600) s = s.slice(0, 596) + '...';
    if (s.length < 20) s = s + " Hold the position and check the protocol's own page.";
    return s;
  }
  function farmSteps(p) {
    var chain = chainOf(p);
    var capital = capitalFor(p);
    var hold = holdDaysFor(p.age_days);
    var weeks = Math.max(1, Math.ceil(hold / 7));
    var eth = isEth(p);
    var gas = eth ? M.gas_l1_usd : M.gas_l2_usd;
    var lockup = round2(capital * M.lockup_apy * (hold / 365));
    var gasWord = eth ? '$' + gas + ' of Ethereum gas' : '$' + gas + ' of gas on a low-fee chain';
    return [
      { text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', cost: 'about ' + gasWord + ' for its first transaction', time: '5 minutes' },
      { text: actionFor(p, capital, chain), cost: '$' + capital + ' of capital and about $' + round2(gas * 2) + ' of gas to open', time: '15 minutes to set up' },
      { text: 'Make one qualifying action each week for ' + weeks + ' weeks, such as a deposit, a borrow, a swap or a vote.', cost: 'about $' + gas + ' of gas a week, $' + round2(gas * weeks) + ' in all', time: '10 minutes a week' },
      { text: 'Hold the position for at least ' + hold + ' days so the activity is counted in more than one snapshot.', cost: 'the $' + capital + ' stays in the position; its opportunity cost is about $' + lockup + ' at a 5% yearly rate', time: hold + ' days' },
      { text: "Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.", cost: 'no fee to check, and never pay to claim; the claim transaction costs about $' + gas + ' of gas', time: '10 minutes' },
      { text: 'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.', cost: 'nothing but the log', time: '5 minutes' }
    ].map(stepText);
  }
  function planCosts(p) {
    var capital = capitalFor(p);
    var hold = holdDaysFor(p.age_days);
    var weeks = Math.max(1, Math.ceil(hold / 7));
    var gas = (isEth(p) ? M.gas_l1_usd : M.gas_l2_usd) * (2 + weeks + 1);
    var timeUsd = round2(round2((20 + 10 * weeks + 15) / 60) * M.time_value_usd_per_hour);
    var lockup = round2(capital * M.lockup_apy * (hold / 365));
    return { capital: capital, gas: round2(gas), time: timeUsd, lockup: lockup, total: round2(gas + timeUsd + lockup) };
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) hash = window.location.search.replace(/^\?/, '');
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.get('q')) state.q = params.get('q');
    if (params.get('p')) state.selected = params.get('p');
    if (params.get('category')) state.category = params.get('category');
    if (params.get('chain')) state.chain = params.get('chain');
    if (params.get('verdict')) state.verdict = params.get('verdict');
    if (params.get('wl')) state.wl = params.get('wl') === '1';
    if (params.get('tab')) state.tab = params.get('tab');
  }
  function writeHash() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('category', state.category);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.verdict !== 'all') params.set('verdict', state.verdict);
    if (state.wl) params.set('wl', '1');
    if (state.tab !== 'board') params.set('tab', state.tab);
    if (state.selected) params.set('p', state.selected);
    var next = params.toString();
    if (next) window.history.replaceState(null, '', '#' + next);
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.category !== 'all' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'all' && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (state.wl && !r.watchlist) return false;
      if (state.verdict !== 'all' && view(r).verdict !== state.verdict) return false;
      if (!q) return true;
      var hay = [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }
  function sortedRows(list) {
    var key = state.sort;
    var decorated = list.map(function (r) { return { r: r, v: view(r) }; });
    decorated.sort(function (a, b) {
      var av, bv;
      if (key === 'name') { av = a.r.name.toLowerCase(); bv = b.r.name.toLowerCase(); }
      else if (key === 'tvl') { av = a.r.tvl_usd; bv = b.r.tvl_usd; }
      else if (key === 'growth') { av = a.r.change_7d === null ? -Infinity : a.r.change_7d; bv = b.r.change_7d === null ? -Infinity : b.r.change_7d; }
      else if (key === 'age') { av = a.r.age_days === null ? Infinity : a.r.age_days; bv = b.r.age_days === null ? Infinity : b.r.age_days; }
      else if (key === 'odds') { av = a.r.launch_odds; bv = b.r.launch_odds; }
      else if (key === 'ev') { av = a.v.ev; bv = b.v.ev; }
      else { av = a.v.implied; bv = b.v.implied; }
      if (av < bv) return -state.dir;
      if (av > bv) return state.dir;
      return a.r.slug < b.r.slug ? -1 : a.r.slug > b.r.slug ? 1 : 0;
    });
    return decorated;
  }

  function header() {
    return el('header', { class: 'top' },
      el('div', { class: 'brand' }, el('span', { class: 'mark' }), el('span', { class: 'brand-name', text: 'Token Radar' })),
      el('div', { class: 'top-meta' },
        el('span', { text: 'Snapshot ' + DATA.as_of }),
        el('span', { text: 'DefiLlama protocol index' }),
        el('span', { text: DATA.model_version + ' model' })
      )
    );
  }

  function lede() {
    var acc = DATA.accounting;
    return el('section', { class: 'lede' },
      el('div', null,
        el('h1', { text: DATA.board_size + ' pre-token protocols, ranked by a fitted implied value' }),
        el('p', { text: 'Every protocol in the snapshot is accounted for: ' + DATA.board_size + ' ranked here, ' + acc.live_token + ' already record a token and are set aside, and ' + acc.excluded.reduce(function (s, e) { return s + e.count; }, 0) + ' are wrapped, staked or exchange products of tokens that already trade. The watchlist of ' + DATA.watchlist_size + ' is the floor, not the ceiling: the radar ranks ' + DATA.early_size + ' more protocols below it. Implied value is a fitted comparable with a wide, stated error band; it is a model, not a promise.' })
      ),
      el('div', { class: 'facts' },
        el('div', { class: 'fact' }, el('span', { text: 'Watchlist covered' }), el('b', { text: DATA.watchlist_size + ' / ' + DATA.watchlist_size })),
        el('div', { class: 'fact' }, el('span', { text: 'Pre-token rows ranked' }), el('b', { text: String(DATA.board_size) })),
        el('div', { class: 'fact' }, el('span', { text: 'Protocols accounted for' }), el('b', { text: String(acc.total) })),
        el('div', { class: 'fact' }, el('span', { text: 'Live-token protocols set aside' }), el('b', { text: String(acc.live_token) }))
      )
    );
  }

  function controls() {
    var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var chains = Array.from(new Set(DATA.rows.reduce(function (all, r) { return all.concat(r.chains || []); }, []))).sort();
    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name, category or chain', value: state.q, 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); render(); });
    function select(id, label, values, current, onChange) {
      var s = el('select', { id: id, 'aria-label': label },
        values.map(function (v) { return el('option', { value: v[0], text: v[1], selected: v[0] === current ? 'selected' : null }); })
      );
      s.addEventListener('change', function () { onChange(s.value); writeHash(); render(); });
      return el('div', { class: 'field' }, el('label', { for: id, text: label }), s);
    }
    var tabs = el('div', { class: 'field' }, el('span', { class: 'sub', text: 'View' }),
      el('div', { class: 'tabs' },
        el('button', { type: 'button', 'aria-pressed': state.tab === 'board' ? 'true' : 'false', text: 'Pre-token board', onclick: function () { state.tab = 'board'; writeHash(); render(); } }),
        el('button', { type: 'button', 'aria-pressed': state.tab === 'live' ? 'true' : 'false', text: 'Live tokens', onclick: function () { state.tab = 'live'; writeHash(); render(); } }),
        el('button', { type: 'button', 'aria-pressed': state.tab === 'model' ? 'true' : 'false', text: 'Model', onclick: function () { state.tab = 'model'; writeHash(); render(); } })
      )
    );
    var wl = el('input', { type: 'checkbox', id: 'wl', checked: state.wl ? 'checked' : null });
    wl.addEventListener('change', function () { state.wl = wl.checked; writeHash(); render(); });
    var count = state.tab === 'board' ? filteredRows().length + ' rows shown' : state.tab === 'live' ? DATA.live.length + ' live-token protocols' : 'how the board is built';
    return el('div', { class: 'controls' },
      el('div', { class: 'field' }, el('label', { for: 'q', text: 'Search' }), search),
      select('category', 'Category', [['all', 'All categories']].concat(categories.map(function (c) { return [c, c]; })), state.category, function (v) { state.category = v; }),
      select('chain', 'Chain', [['all', 'All chains']].concat(chains.map(function (c) { return [c, c]; })), state.chain, function (v) { state.chain = v; }),
      select('verdict', 'Farm verdict', [['all', 'Any verdict'], ['WORTH IT', 'WORTH IT'], ['MARGINAL', 'MARGINAL'], ['SKIP', 'SKIP']], state.verdict, function (v) { state.verdict = v; }),
      el('label', { class: 'check' }, wl, ' Watchlist only'),
      tabs,
      el('span', { class: 'count', text: count })
    );
  }

  function sortHeader(key, label) {
    return el('th', { scope: 'col' },
      el('button', { type: 'button', onclick: function () { if (state.sort === key) state.dir = -state.dir; else { state.sort = key; state.dir = key === 'name' ? 1 : -1; } render(); } },
        label,
        state.sort === key ? el('span', { 'aria-hidden': 'true', text: state.dir < 0 ? ' v' : ' ^' }) : null
      )
    );
  }
  function verdictChip(v) {
    return el('span', { class: 'verdict ' + (v === 'WORTH IT' ? 'v-worth' : v === 'MARGINAL' ? 'v-marg' : 'v-skip'), text: v });
  }

  function boardTable() {
    var list = sortedRows(filteredRows());
    if (list.length === 0) {
      return el('div', { class: 'panel' }, el('div', { class: 'empty' },
        el('h2', { text: 'No protocol matches that filter' }),
        el('p', { text: 'Clear the search or pick another category, chain or verdict to see the board again.' }),
        el('button', { class: 'button primary', type: 'button', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; state.verdict = 'all'; state.wl = false; writeHash(); render(); } })
      ));
    }
    var max = 1;
    list.forEach(function (d) { if (d.v.implied > max) max = d.v.implied; });
    var tbody = el('tbody');
    list.forEach(function (d, i) {
      var r = d.r;
      var growth = r.change_7d === null ? 'n/a' : fmtPct(r.change_7d);
      var growthClass = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      var tr = el('tr', {
        'data-selected': state.selected === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
      },
        el('td', { class: 'num', text: String(sandboxActive() || state.sort !== 'implied' || state.dir !== -1 ? i + 1 : r.rank) }),
        el('td', null, el('div', { class: 'name' },
          el('b', { text: r.name }),
          el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') })
        ), r.watchlist ? el('span', { class: 'wl', text: 'WATCHLIST' }) : null),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + growthClass, text: growth }),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', { class: 'num', text: fmtOdds(r.launch_odds) }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(3, Math.round((d.v.implied / max) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(d.v.implied) })
        )),
        el('td', { class: 'num', text: fmtUsd(d.v.ev) }),
        el('td', null, verdictChip(d.v.verdict))
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Pre-token protocols ranked by implied value. Odds are the cohort launch share; EV is odds x implied x the farmer share, against the plan cost. Select a row for its model, its odds and its farm plan.' }),
          el('thead', null, el('tr', null,
            sortHeader('implied', 'Rank'),
            sortHeader('name', 'Protocol'),
            sortHeader('tvl', 'TVL'),
            sortHeader('growth', '7d'),
            sortHeader('age', 'Age'),
            sortHeader('odds', 'Odds'),
            sortHeader('implied', 'Implied value'),
            sortHeader('ev', 'EV'),
            el('th', { scope: 'col', text: 'Verdict' })
          )),
          tbody
        )
      )
    );
  }

  function liveTable() {
    var q = state.q.trim().toLowerCase();
    var list = DATA.live.filter(function (r) {
      if (state.category !== 'all' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'all' && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (!q) return true;
      return [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase().indexOf(q) >= 0;
    });
    var tbody = el('tbody');
    list.forEach(function (r) {
      tbody.appendChild(el('tr', null,
        el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }), el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') }))),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + (r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', { class: 'num', text: r.symbol || 'token' })
      ));
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Live tokens: these protocols already record a token, so their market cap is a fact, not a model. They are set aside from the ranking, and the ones with a recorded market cap are the comps the value curve is fitted on.' }),
          el('thead', null, el('tr', null, el('th', { scope: 'col', text: 'Protocol' }), el('th', { scope: 'col', text: 'TVL' }), el('th', { scope: 'col', text: '7d' }), el('th', { scope: 'col', text: 'Market cap' }), el('th', { scope: 'col', text: 'Symbol' }))),
          tbody
        )
      )
    );
  }

  function miniTable(head, rows) {
    return el('table', { class: 'mini' },
      el('thead', null, el('tr', null, head.map(function (h) { return el('th', { scope: 'col', text: h }); }))),
      el('tbody', null, rows.map(function (cells) {
        return el('tr', null, cells.map(function (c) { return el('td', { class: 'num', text: c }); }));
      }))
    );
  }

  function modelView() {
    var acc = DATA.accounting;
    var exclRows = acc.excluded.map(function (e) { return ['Set aside: ' + e.reason, String(e.count)]; });
    var slider = function (label, min, max, step, value, format, onInput) {
      var out = el('output', { text: format(value) });
      var input = el('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': label });
      input.addEventListener('input', function () { var v = parseFloat(input.value); out.textContent = format(v); onInput(v); render(); });
      return el('div', { class: 'row' }, el('label', { text: label }), input, out);
    };
    return el('section', { class: 'panel model' },
      el('h2', { text: 'How the board is built' }),
      el('p', { text: 'The implied value is a comparable fitted on the snapshot itself. Every protocol that records a market cap (the live comps, n=' + FIT.n + ') gives one (TVL, market cap) pair; a least-squares line in log space through those pairs is the value curve, and two bounded terms adjust it. The fit is recomputed from the input on every run: no constant in the curve is chosen by hand, and no protocol name is special-cased anywhere in the model.' }),
      el('div', { class: 'formula' }, 'curve = exp(' + FIT.alpha + ' + ' + FIT.beta + ' x ln(tvl_usd))   implied = round(curve x (1 + ' + M.growth_weight + ' x clamp(change_7d, -60, 120)/100) x (' + M.maturity_floor + ' + ' + M.maturity_range + ' x min(age_days, 1095)/1095))'),
      el('p', { text: 'Held-out honesty: five-fold cross-validation on the live comps (each fold refits the curve on the other four) gives the log-RMSE figures below; the starter model\'s fixed 0.25x formula is measured on the same protocols. The curve\'s slope of ' + FIT.beta + ' says market caps grow slower than TVL, so a flat multiple overvalues the largest protocols. Category peer multiples were fitted and dropped: they did not survive cross-validation. The residual interquartile range of the fit, ' + Math.exp(FIT.resid_q25).toFixed(2) + 'x to ' + Math.exp(FIT.resid_q75).toFixed(2) + 'x, is shown on every row as the estimate\'s own width.' }),
      miniTable(['Value model', 'Held-out log-RMSE (lower is better)'], [
        ['Starter radar-1 (fixed 0.25 x TVL)', FIT.starter_log_rmse.toFixed(2)],
        ['Fitted comps curve alone', FIT.cv_log_rmse_curve.toFixed(2)],
        ['This model (curve + bounded growth and maturity)', FIT.cv_log_rmse_model.toFixed(2)]
      ]),
      el('p', { text: 'Launch odds are a cohort base rate: of the protocols in a category, and of the protocols in an age band, what share already record a token, each shrunk toward the snapshot base rate of ' + fmtOdds(DATA.odds.base_rate) + ' and averaged in logit space. Cross-validated on all ' + acc.total + ' protocols:' }),
      miniTable(['Odds model', 'Brier (lower is better)', 'Log loss (lower is better)'], [
        ['Base rate for everyone', DATA.odds.base_brier.toFixed(3), DATA.odds.base_log_loss.toFixed(3)],
        ['Cohort odds (category + age band)', DATA.odds.cv_brier.toFixed(3), DATA.odds.cv_log_loss.toFixed(3)]
      ]),
      el('p', { text: 'Odds are not a launch forecast and name no date: they say how normal a launch is for protocols like this one. A TVL term in the odds was fitted and dropped for the same reason as the category multiples. The farm verdict prices each row\'s own plan (gas by chain class, time at $' + M.time_value_usd_per_hour + '/hour, the locked capital\'s opportunity cost at ' + Math.round(M.lockup_apy * 100) + '% a year) against expected value = odds x implied x a farmer share of ' + (M.farmer_share * 100).toFixed(3) + '% of the launch: WORTH IT at ' + M.verdict_worth_ratio + 'x the cost or better, MARGINAL when it covers the cost, SKIP below.' }),
      el('h3', { text: 'Every protocol in the snapshot, accounted for' }),
      miniTable(['Where each of the ' + acc.total + ' protocols sits', 'Count'], [
        ['Ranked on the board', String(acc.ranked)],
        ['Already record a token (set aside as the live set)', String(acc.live_token)]
      ].concat(exclRows)),
      el('h3', { text: 'Model sandbox' }),
      el('p', { text: 'Move a term and the board re-ranks at once. This changes the page only; board.json keeps the stated model.' }),
      el('div', { class: 'sandbox' },
        slider('Growth weight', 0, 0.6, 0.05, state.sb.growth, function (v) { return v.toFixed(2); }, function (v) { state.sb.growth = v; }),
        slider('Maturity floor', 0.5, 1, 0.05, state.sb.matFloor, function (v) { return v.toFixed(2); }, function (v) { state.sb.matFloor = v; }),
        slider('Farmer share', 0.00001, 0.0005, 0.00001, state.sb.share, function (v) { return (v * 100).toFixed(3) + '%'; }, function (v) { state.sb.share = v; }),
        el('div', null, el('button', { class: 'button', type: 'button', text: 'Reset to the stated model', onclick: function () { state.sb = { growth: M.growth_weight, matFloor: M.maturity_floor, share: M.farmer_share }; render(); } }))
      )
    );
  }

  var dialog = el('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', function () { state.selected = null; writeHash(); });

  function openDetail(slug) {
    var row = DATA.rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) return;
    state.selected = slug;
    writeHash();
    dialog.textContent = '';
    var v = view(row);
    var costs = planCosts(row);
    var check = impliedOf(row, { growth: M.growth_weight, matFloor: M.maturity_floor, share: M.farmer_share });
    var oddsCheck = round4(oddsOf(row)) === row.launch_odds;
    var catRate = DATA.odds.by_category[row.category || 'Other'];
    var bandRate = DATA.odds.by_age_band[ageBand(row.age_days)];
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'brand-name', text: 'Rank ' + row.rank + ' of ' + DATA.board_size + (row.watchlist ? ' · on the watchlist' : ' · early, below the watchlist floor') }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' on ' + (row.chains && row.chains.length ? row.chains.join(', ') : 'an unnamed chain') + ' · records no token' })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Implied value' }),
      el('div', { class: 'equation' },
        el('div', null, el('span', { text: 'TVL' }), el('b', { class: 'num', text: fmtUsd(row.tvl_usd) })),
        el('div', null, el('span', { text: 'Comps curve at this TVL' }), el('b', { class: 'num', text: fmtUsd(row.curve_value_usd) })),
        el('div', null, el('span', { text: 'Seven-day growth ' + fmtPct(row.change_7d) }), el('b', { class: 'num', text: 'x ' + row.growth_multiplier.toFixed(4) })),
        el('div', null, el('span', { text: 'Age with no token ' + fmtAge(row.age_days) }), el('b', { class: 'num', text: 'x ' + row.maturity_multiplier.toFixed(4) })),
        el('div', { class: 'total' }, el('span', { text: 'Implied value' }), el('b', { class: 'num', text: fmtUsd(row.implied_value_usd) }))
      ),
      el('p', { text: 'The fit\'s residual interquartile range puts a launch like this between ' + fmtUsd(row.band_low_usd) + ' and ' + fmtUsd(row.band_high_usd) + '. The page recomputes this row as ' + fmtUsd(check) + (check === row.implied_value_usd ? ', the same number board.json carries.' : ', which differs from the board: the data would be stale.') })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Launch odds' }),
      el('div', { class: 'equation' },
        el('div', null, el('span', { text: (row.category || 'Other') + ' protocols with a token' }), el('b', { class: 'num', text: catRate === undefined ? 'n/a' : fmtOdds(catRate) })),
        el('div', null, el('span', { text: 'Age band ' + ageBand(row.age_days) + ' with a token' }), el('b', { class: 'num', text: fmtOdds(bandRate) })),
        el('div', null, el('span', { text: 'Snapshot base rate' }), el('b', { class: 'num', text: fmtOdds(DATA.odds.base_rate) })),
        el('div', { class: 'total' }, el('span', { text: 'Cohort odds' }), el('b', { class: 'num', text: fmtOdds(row.launch_odds) }))
      ),
      el('p', { text: 'A base rate for protocols like this one, cross-validated against the snapshot (Brier ' + DATA.odds.cv_brier.toFixed(3) + ' against the base rate\'s ' + DATA.odds.base_brier.toFixed(3) + '). It is not a forecast and names no launch date.' + (oddsCheck ? '' : ' The page\'s recomputation differs from the board on this row.') })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm verdict' }),
      el('div', { class: 'equation' },
        el('div', null, el('span', { text: 'Expected value (odds x implied x ' + (M.farmer_share * 100).toFixed(3) + '%)' }), el('b', { class: 'num', text: fmtUsd(row.expected_value_usd) })),
        el('div', null, el('span', { text: 'Gas for the plan' }), el('b', { class: 'num', text: fmtUsd(costs.gas) })),
        el('div', null, el('span', { text: 'Time at $' + M.time_value_usd_per_hour + '/hour' }), el('b', { class: 'num', text: fmtUsd(costs.time) })),
        el('div', null, el('span', { text: 'Locked capital $' + costs.capital + ', opportunity cost' }), el('b', { class: 'num', text: fmtUsd(costs.lockup) })),
        el('div', { class: 'total' }, el('span', { text: 'Verdict' }), el('b', null, verdictChip(row.verdict)))
      ),
      el('p', { text: 'All-in cost ' + fmtUsd(row.farm_cost_usd) + ' against expected value ' + fmtUsd(row.expected_value_usd) + ': the plan pays for itself ' + (row.farm_cost_usd > 0 ? (row.expected_value_usd / row.farm_cost_usd).toFixed(1) : 'n/a') + ' times over, before any launch is certain.' + (sandboxActive() ? ' The board behind this page is showing sandbox values; this section states the model as handed in.' : '') })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm plan' }),
      el('ol', { class: 'steps' }, farmSteps(row).map(function (s) {
        var at = s.indexOf(' Cost: ');
        var action = at >= 0 ? s.slice(0, at) : s;
        var tail = at >= 0 ? s.slice(at + 1) : '';
        return el('li', null, el('b', { text: action }), el('span', { class: 'cost', text: tail }));
      }))
    ));
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function render() {
    app.textContent = '';
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header());
    shell.appendChild(lede());
    shell.appendChild(controls());
    if (state.tab === 'board') shell.appendChild(boardTable());
    else if (state.tab === 'live') shell.appendChild(liveTable());
    else shell.appendChild(modelView());
    app.appendChild(shell);
    app.setAttribute('aria-busy', 'false');
    if (!dialog.isConnected) app.appendChild(dialog);
    if (state.selected) openDetail(state.selected);
  }

  readHash();
  render();
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dialog.open) dialog.close();
  });
})();
