#!/usr/bin/env node
/**
 * Build the static public verification page from the manifest produced by
 * verify-onchain-source.js.
 *
 * Reads:  deployments/source-verification-manifest.json  (or --manifest path)
 * Writes: blocky-chain-forge/public/verified-contracts.html   (self-contained, pre-rendered)
 *         blocky-chain-forge/public/verified-contracts.json   (copy of the manifest)
 *
 * The HTML is fully self-contained: inline CSS, no external stylesheet, script,
 * font, or image, and the table is pre-rendered so it works with JavaScript off.
 * No em-dashes.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const CONTRACTS_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CONTRACTS_ROOT, '..', '..');

function parseArgs(argv) {
  const a = {
    manifest: path.resolve(CONTRACTS_ROOT, 'deployments', 'source-verification-manifest.json'),
    outDir: path.resolve(REPO_ROOT, 'blocky-chain-forge', 'public'),
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--manifest') a.manifest = path.resolve(process.cwd(), argv[++i]);
    else if (argv[i] === '--outdir') a.outDir = path.resolve(process.cwd(), argv[++i]);
  }
  return a;
}

const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const MATCH_META = {
  full: { label: 'Full match', cls: 'full', dot: '#16a34a' },
  partial: { label: 'Partial match', cls: 'partial', dot: '#d97706' },
  nomatch: { label: 'No match', cls: 'nomatch', dot: '#dc2626' },
  error: { label: 'Error', cls: 'error', dot: '#6b7280' },
};

function shortHash(h) {
  if (!h) return '<span class="muted">n/a</span>';
  const x = h.startsWith('0x') ? h.slice(2) : h;
  return '<span class="mono" title="' + esc(h) + '">' + esc(x.slice(0, 10)) + '&hellip;' + esc(x.slice(-8)) + '</span>';
}

function row(c) {
  const m = MATCH_META[c.match] || MATCH_META.error;
  const flags = [];
  if (c.hasImmutables) flags.push('immutables');
  if (c.hasLibraries) flags.push('libraries');
  const flagsHtml = flags.length ? '<span class="flags">' + flags.map(esc).join(', ') + '</span>' : '';
  const explorer = 'https://explorer.aere.network/address/' + esc(c.address);
  return (
    '<tr class="r-' + m.cls + '">' +
    '<td class="name"><strong>' + esc(c.name) + '</strong>' + (c.note ? '<span class="note">' + esc(c.note) + '</span>' : '') + '</td>' +
    '<td class="addr"><a href="' + explorer + '" target="_blank" rel="noopener" class="mono">' + esc(c.address) + '</a></td>' +
    '<td class="status"><span class="pill ' + m.cls + '"><span class="d"></span>' + m.label + '</span>' + flagsHtml + '</td>' +
    '<td class="mono cmp">' + esc(c.compiler || '') + (c.viaIR ? '<span class="tag">viaIR</span>' : '') + (c.optimizer && c.optimizer.enabled ? '<span class="tag">opt ' + esc(c.optimizer.runs) + '</span>' : '') + '</td>' +
    '<td>' + shortHash(c.onchainMetadataHash) + '</td>' +
    '<td>' + shortHash(c.compiledMetadataHash) + '</td>' +
    '</tr>'
  );
}

function build(manifest) {
  const s = manifest.summary;
  const groups = {};
  for (const c of manifest.contracts) {
    const g = c.group || 'Other';
    (groups[g] = groups[g] || []).push(c);
  }
  const groupOrder = Object.keys(groups);

  let tableSections = '';
  for (const g of groupOrder) {
    const rows = groups[g].map(row).join('\n');
    tableSections +=
      '<tbody class="group"><tr class="ghead"><td colspan="6">' + esc(g) + '</td></tr>\n' + rows + '</tbody>\n';
  }

  const genDate = esc(manifest.generatedAt);
  const reproCmd = 'node scripts/verify-onchain-source.js';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Verified Contracts, AERE Network</title>
<meta name="description" content="Independent source verification of AERE Network flagship contracts. On-chain runtime bytecode is matched against published Solidity source using a Sourcify-style bytecode and metadata comparison." />
<link rel="canonical" href="https://aere.network/verified" />
<style>
  :root{
    --ink:#0a1326; --head:#1a3358; --muted:#64748b; --line:#e2e8f0; --panel:#f8fafc;
    --full:#16a34a; --fullbg:#ecfdf5; --partial:#d97706; --partialbg:#fffbeb; --no:#dc2626; --nobg:#fef2f2;
    --accent:#1e6feb;
  }
  *{box-sizing:border-box}
  body{margin:0;background:#fff;color:var(--ink);font:400 15px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;-webkit-font-smoothing:antialiased}
  .wrap{max-width:1120px;margin:0 auto;padding:0 24px}
  header.top{background:linear-gradient(180deg,#f2f7ff 0%,#ffffff 100%);border-bottom:1px solid var(--line)}
  header.top .wrap{padding:44px 24px 34px}
  .eyebrow{font:700 11px/1 system-ui;text-transform:uppercase;letter-spacing:.2em;color:var(--accent);margin:0 0 12px}
  h1{font:300 40px/1.12 system-ui;color:var(--head);margin:0 0 14px;letter-spacing:-.01em}
  h1 b{font-weight:600}
  .lede{font-size:17px;color:#334155;max-width:760px;margin:0}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}

  .cards{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin:28px 0 4px}
  @media(max-width:720px){.cards{grid-template-columns:repeat(2,1fr)}}
  .card{border:1px solid var(--line);border-radius:12px;padding:16px 18px;background:#fff}
  .card .n{font:600 30px/1 system-ui;letter-spacing:-.02em}
  .card .l{font:600 12px/1.2 system-ui;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-top:6px}
  .card.full .n{color:var(--full)} .card.partial .n{color:var(--partial)} .card.no .n{color:var(--no)} .card.total .n{color:var(--head)}

  section{padding:30px 0}
  h2{font:400 24px/1.2 system-ui;color:var(--head);margin:0 0 12px;border-bottom:1px solid var(--line);padding-bottom:10px}
  p{color:#1f2937}
  .legend{display:flex;flex-wrap:wrap;gap:22px;margin:6px 0 0}
  .legend div{font-size:14px;color:#334155;max-width:330px}
  .legend b{display:inline-flex;align-items:center;gap:8px}
  .d{width:10px;height:10px;border-radius:50%;display:inline-block}
  .pill{display:inline-flex;align-items:center;gap:7px;font:600 12px/1 system-ui;padding:5px 10px;border-radius:999px;white-space:nowrap}
  .pill .d{width:8px;height:8px}
  .pill.full{background:var(--fullbg);color:#166534} .pill.full .d{background:var(--full)}
  .pill.partial{background:var(--partialbg);color:#9a3412} .pill.partial .d{background:var(--partial)}
  .pill.nomatch{background:var(--nobg);color:#991b1b} .pill.nomatch .d{background:var(--no)}
  .pill.error{background:#f1f5f9;color:#475569} .pill.error .d{background:#6b7280}

  .tablewrap{overflow-x:auto;border:1px solid var(--line);border-radius:12px}
  table{width:100%;border-collapse:collapse;font-size:13px;min-width:860px}
  th{font:700 10px/1.2 system-ui;text-transform:uppercase;letter-spacing:.13em;color:var(--muted);background:var(--panel);text-align:left;padding:11px 14px;border-bottom:1px solid var(--line);position:sticky;top:0}
  td{padding:12px 14px;border-bottom:1px solid #eef2f7;vertical-align:top}
  tr.ghead td{background:#0a1326;color:#cbd5e1;font:700 10px/1 system-ui;text-transform:uppercase;letter-spacing:.16em;padding:9px 14px}
  td.name strong{font-weight:600;color:var(--head)} td.name .note{display:block;font-size:11.5px;color:var(--muted);margin-top:3px;font-weight:400;max-width:320px}
  td.addr a{color:#1a3358;text-decoration:none;font-size:11.5px} td.addr a:hover{text-decoration:underline}
  td.cmp{font-size:11px;color:#475569}
  .tag{display:inline-block;margin-left:6px;font:600 9.5px/1 system-ui;letter-spacing:.05em;text-transform:uppercase;color:#475569;background:#eef2f7;padding:3px 5px;border-radius:4px}
  .flags{display:block;font-size:10.5px;color:var(--muted);margin-top:5px}
  .muted{color:var(--muted)}
  .mono[title]{cursor:help}

  .note-box{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:8px;padding:16px 18px;margin:14px 0}
  pre{background:#0a1326;color:#cbd5e1;padding:14px 18px;border-radius:8px;font:500 12.5px/1.7 ui-monospace,Menlo,Consolas,monospace;overflow:auto}
  pre .c{color:#94a3b8}
  ul.tight li{margin:6px 0;color:#334155;font-size:14.5px}
  a.dl{display:inline-block;margin-top:6px;color:var(--accent);text-decoration:none;font-weight:600;font-size:14px}
  a.dl:hover{text-decoration:underline}
  footer{border-top:1px solid var(--line);color:var(--muted);font-size:12.5px;padding:26px 0 50px}
  footer .wrap{display:flex;flex-wrap:wrap;gap:8px 26px}
  code{background:#f1f5f9;padding:2px 6px;border-radius:3px;font-size:12.5px;color:#0f172a;font-family:ui-monospace,Menlo,Consolas,monospace}
</style>
</head>
<body>
<header class="top">
  <div class="wrap">
    <p class="eyebrow">AERE Network, Chain ID 2800</p>
    <h1>Verified <b>Contracts</b></h1>
    <p class="lede">Independent, reproducible proof that each deployed contract's on-chain runtime bytecode matches its published Solidity source. This uses a Sourcify-style bytecode and metadata comparison: the code running at each address is fetched with <code>eth_getCode</code> and compared byte for byte against the compiled artifact, with constructor immutables and library links masked and the embedded metadata hash checked.</p>
    <div class="cards">
      <div class="card total"><div class="n">${s.total}</div><div class="l">Contracts checked</div></div>
      <div class="card full"><div class="n">${s.full}</div><div class="l">Full match</div></div>
      <div class="card partial"><div class="n">${s.partial}</div><div class="l">Partial match</div></div>
      <div class="card no"><div class="n">${s.nomatch}</div><div class="l">No match</div></div>
    </div>
  </div>
</header>

<div class="wrap">
  <section>
    <h2>What full and partial mean</h2>
    <div class="legend">
      <div><b><span class="d" style="background:var(--full)"></span>Full match</b><br/>The on-chain executable bytecode and the embedded metadata hash are byte-identical to the compiled artifact. This proves the exact source and compiler settings in this repository were deployed.</div>
      <div><b><span class="d" style="background:var(--partial)"></span>Partial match</b><br/>The executable bytecode is byte-identical, but the trailing metadata hash differs. The deployed logic is this source, recompiled with slightly different metadata, for example a different set of surrounding source files, file paths, or comments in the compilation unit.</div>
      <div><b><span class="d" style="background:var(--no)"></span>No match</b><br/>The executable bytecode itself differs. The deployed code is not this source.</div>
    </div>
  </section>

  <section style="padding-top:6px">
    <h2>Results</h2>
    <div class="tablewrap">
      <table>
        <thead>
          <tr>
            <th>Contract</th>
            <th>Address</th>
            <th>Status</th>
            <th>Compiler</th>
            <th>On-chain metadata hash</th>
            <th>Source metadata hash</th>
          </tr>
        </thead>
        ${tableSections}
      </table>
    </div>
    <a class="dl" href="/verified-contracts.json">Download the full verification manifest (JSON)</a>
  </section>

  <section>
    <h2>Reproduce this yourself</h2>
    <p>Every result on this page is reproducible from the public source tree against the public RPC. No trust in AERE is required.</p>
    <pre><span class="c"># from aerenew/contracts, using the committed Hardhat build artifacts</span>
${reproCmd}

<span class="c"># verify a single address against a specific artifact</span>
node scripts/verify-onchain-source.js \\
  --address 0x4E8e9682329e646784fB3bd01430aA4bA54D8fFC \\
  --artifact artifacts/contracts/pqc/AereFalcon512Verifier.sol/AereFalcon512Verifier.json \\
  --name AereFalcon512Verifier</pre>
    <p>The verifier has zero external dependencies. It reads <code>deployedBytecode</code> from the committed artifact, fetches <code>eth_getCode</code> from <code>${esc(manifest.rpc)}</code>, masks immutables and library links from the compiler build-info, parses the CBOR metadata trailer, and reports full, partial, or no match. Rebuild this page with <code>node scripts/gen-verified-page.js</code>.</p>
  </section>

  <section>
    <h2>Honest limitations</h2>
    <div class="note-box">
      <ul class="tight">
        <li>This is a <b>bytecode and metadata match</b>, the same method Sourcify uses. It proves the deployed runtime bytecode corresponds to the published source. It does not re-run the Solidity compiler in this page, and it is not a formal audit of the source logic.</li>
        <li><b>Full versus partial.</b> A full match binds the exact metadata hash, so the precise source, comments, and settings are pinned. A partial match proves identical executable logic while the metadata trailer differs, which is expected when a contract was compiled in a different unit at deploy time. Both are honestly labelled above, none are hidden.</li>
        <li><b>Immutables and libraries.</b> Constructor immutables, such as a token or verifier address baked in at deploy, and any library link addresses are masked before comparison, following the Sourcify convention, since they are deploy-time values rather than source.</li>
        <li><b>Scope.</b> This covers AERE's own flagship and audit-pass-stack contracts. Vendored third-party verifiers deployed from their own upstream build, such as the Succinct SP1 Groth16 verifier, are consumed by the contracts here but are not re-derived from this repository.</li>
        <li><b>Follow-up.</b> A full hosted Sourcify or Blockscout verification instance, which recompiles from standard-JSON input and serves per-contract source browsing, is a larger piece of infrastructure and is planned separately.</li>
      </ul>
    </div>
  </section>
</div>

<footer>
  <div class="wrap">
    <span>Generated ${genDate}</span>
    <span>Chain ID ${esc(manifest.chainId)}</span>
    <span>Block ${esc(manifest.blockNumber)}</span>
    <span>RPC ${esc(manifest.rpc)}</span>
    <span>Method: Sourcify-style bytecode and metadata match</span>
  </div>
</footer>
</body>
</html>
`;
}

function main() {
  const args = parseArgs(process.argv);
  if (!fs.existsSync(args.manifest)) {
    console.error('Manifest not found:', args.manifest, '\nRun: node scripts/verify-onchain-source.js first.');
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));
  const html = build(manifest);
  fs.mkdirSync(args.outDir, { recursive: true });
  const htmlPath = path.join(args.outDir, 'verified-contracts.html');
  const jsonPath = path.join(args.outDir, 'verified-contracts.json');
  fs.writeFileSync(htmlPath, html);
  fs.writeFileSync(jsonPath, JSON.stringify(manifest, null, 2));
  console.log('Wrote', htmlPath);
  console.log('Wrote', jsonPath);
  console.log('Summary:', JSON.stringify(manifest.summary));
}

if (require.main === module) main();
