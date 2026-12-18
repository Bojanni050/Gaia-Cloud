#!/usr/bin/env node
/**
 * verify-hypothesis-contract.js — machine-checks HYPOTHESIS-CONTRACT.md against
 * both codebases. No dependencies beyond Node itself.
 *
 * Usage:
 *   node verify-hypothesis-contract.js --gaia <Gaia-Cloud dir> --cortexiq <cortexiq dir>
 *
 * Exit 0 = the contract and the code agree. Exit 1 = drift: the build is red.
 */
'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- args

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--gaia') out.gaia = argv[++i];
    else if (argv[i] === '--cortexiq') out.cortexiq = argv[++i];
    else if (argv[i] === '--contract') out.contract = argv[++i];
    else { console.error(`unknown argument: ${argv[i]}`); process.exit(2); }
  }
  out.contract = out.contract || path.join(__dirname, 'HYPOTHESIS-CONTRACT.md');
  if (!out.gaia || !out.cortexiq) {
    console.error('usage: node verify-hypothesis-contract.js --gaia <dir> --cortexiq <dir> [--contract <file>]');
    process.exit(2);
  }
  return out;
}

const args = parseArgs(process.argv);

// ---------------------------------------------------------------- contract JSON extraction

function loadContract(mdPath) {
  const md = fs.readFileSync(mdPath, 'utf8');
  const m = md.match(/```json contract-v1\n([\s\S]*?)```/);
  if (!m) throw new Error(`no \`\`\`json contract-v1 block found in ${mdPath}`);
  return JSON.parse(m[1]);
}

// ---------------------------------------------------------------- code extraction

// Gaia: const VALID_TRANSITIONS = { proposed: [...], ... };
function readGaiaTransitions(gaiaDir) {
  const p = path.join(gaiaDir, 'services/cognition/src/transitions.js');
  const src = fs.readFileSync(p, 'utf8');
  const m = src.match(/const VALID_TRANSITIONS = \{([\s\S]*?)\n\};/);
  if (!m) throw new Error(`VALID_TRANSITIONS not found in ${p}`);
  const obj = new Function(`return {\n${m[1]}\n};`)();
  // normalize: {status: [targets]}
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = v.map(String);
  return out;
}

function readGaiaVerwerpBronnen(gaiaDir) {
  const p = path.join(gaiaDir, 'services/cognition/src/hypotheses.js');
  const src = fs.readFileSync(p, 'utf8');
  const m = src.match(/const VERWERP_BRONNEN = \[([^\]]*)\]/);
  if (!m) throw new Error(`VERWERP_BRONNEN not found in ${p}`);
  return m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
}

// CortexIQ: var validTransitions = map[string][]string{ "proposed": {"testing", ...}, ... }
function readCortexiqTransitions(cxDir) {
  const p = path.join(cxDir, 'internal/brain/hypothesis.go');
  const src = fs.readFileSync(p, 'utf8');
  const m = src.match(/var validTransitions = map\[string\]\[\]string\{([\s\S]*?)\n\}/);
  if (!m) throw new Error(`validTransitions not found in ${p}`);
  const out = {};
  const re = /"(\w+)"\s*:\s*\{([^}]*)\}/g;
  let mm;
  while ((mm = re.exec(m[1])) !== null) {
    out[mm[1]] = mm[2].split(',').map((s) => s.trim().replace(/"/g, '')).filter(Boolean);
  }
  if (Object.keys(out).length === 0) throw new Error(`no transitions parsed from ${p}`);
  return out;
}

function readCortexiqStatusFilter(cxDir) {
  const p = path.join(cxDir, 'cmd/cli/main.go');
  const src = fs.readFileSync(p, 'utf8');
  const m = src.match(/Filter by status: ([^"]*)"/);
  if (!m) return null;
  return m[1].split(',').map((s) => s.trim());
}

function fileContains(f, needle) {
  return fs.readFileSync(f, 'utf8').includes(needle);
}

// ---------------------------------------------------------------- comparison helpers

function sameSet(a, b) {
  const sa = [...a].sort().join('|');
  const sb = [...b].sort().join('|');
  return sa === sb;
}

function sameMap(a, b) {
  if (!sameSet(Object.keys(a), Object.keys(b))) return false;
  for (const k of Object.keys(a)) if (!sameSet(a[k], b[k])) return false;
  return true;
}

function canonicalize(transitions, alias) {
  // rename statuses and targets through the alias map (e.g. expired -> lapsed)
  const canon = (s) => alias[s] || s;
  const out = {};
  for (const [k, targets] of Object.entries(transitions)) {
    out[canon(k)] = targets.map(canon);
  }
  return out;
}

function edgeSet(transitions) {
  const edges = [];
  for (const [from, targets] of Object.entries(transitions)) {
    for (const to of targets) edges.push(`${from}->${to}`);
  }
  return new Set(edges);
}

// ---------------------------------------------------------------- checks

const failures = [];
const passes = [];
function check(name, ok, detail) {
  if (ok) { passes.push(name); }
  else { failures.push(`${name}${detail ? ` — ${detail}` : ''}`); }
}

function main() {
  const contract = loadContract(args.contract);

  const gaiaCode = readGaiaTransitions(args.gaia);
  const cxCode = readCortexiqTransitions(args.cortexiq);

  // 1. status vocabularies
  check('cortexiq statuses == Go map keys',
    sameSet(Object.keys(cxCode), contract.statuses.cortexiq),
    `code: [${Object.keys(cxCode).join(', ')}] doc: [${contract.statuses.cortexiq.join(', ')}]`);
  check('gaia statuses == VALID_TRANSITIONS keys',
    sameSet(Object.keys(gaiaCode), contract.statuses.gaia),
    `code: [${Object.keys(gaiaCode).join(', ')}] doc: [${contract.statuses.gaia.join(', ')}]`);

  // 2. transition tables, exactly
  check('cortexiq transitions == code',
    sameMap(cxCode, contract.transitions.cortexiq),
    `code: ${JSON.stringify(cxCode)}`);
  check('gaia transitions == code',
    sameMap(gaiaCode, contract.transitions.gaia),
    `code: ${JSON.stringify(gaiaCode)}`);

  // 3. edge diffs — computed vs documented
  const cxCanon = canonicalize(cxCode, contract.aliases.gaia || {});
  const gaiaCanon = canonicalize(gaiaCode, contract.aliases.gaia || {});
  const cxEdges = edgeSet(cxCanon);
  const gaiaEdges = edgeSet(gaiaCanon);
  const computed = [];
  for (const e of cxEdges) if (!gaiaEdges.has(e)) computed.push({ edge: e, only: 'cortexiq' });
  for (const e of gaiaEdges) if (!cxEdges.has(e)) computed.push({ edge: e, only: 'gaia' });
  const documented = contract.edge_diffs.map((d) => ({ edge: `${canonical(d.from)}->${canonical(d.to)}`, only: d.only, delta: d.delta }));
  function canonical(s) { return (contract.aliases.gaia || {})[s] || s; }
  const compKey = (x) => `${x.edge}|${x.only}`;
  const compSet = new Set(computed.map(compKey));
  const docSet = new Set(documented.map(compKey));
  const missingInDoc = [...compSet].filter((k) => !docSet.has(k));
  const staleInDoc = [...docSet].filter((k) => !compSet.has(k));
  check('every differing edge is documented under a delta', missingInDoc.length === 0,
    `undocumented: ${missingInDoc.join(', ')}`);
  check('every documented diff exists in code', staleInDoc.length === 0,
    `stale: ${staleInDoc.join(', ')}`);
  check('every edge_diff carries a delta id',
    contract.edge_diffs.every((d) => /^D\d+$/.test(d.delta)));

  // 4. verwerp_bronnen
  const bronnen = readGaiaVerwerpBronnen(args.gaia);
  check('gaia VERWERP_BRONNEN == contract',
    sameSet(bronnen, contract.policy_checks.gaia_verwerp_bronnen),
    `code: [${bronnen.join(', ')}]`);

  // 5. name anchors — the files/literals the behavioural deltas cite still exist.
  //    These catch file-level drift only; see §7 of the contract for scope.
  for (const a of contract.policy_checks.anchors || []) {
    const dir = a.repo === 'gaia' ? args.gaia : args.cortexiq;
    const p = path.join(dir, a.file);
    let src;
    try {
      src = fs.readFileSync(p, 'utf8');
    } catch (e) {
      check(`anchor ${a.repo}:${a.file}`, false, `unreadable: ${e.message}`);
      continue;
    }
    for (const needle of a.contains) {
      check(`anchor ${a.repo}:${path.basename(a.file)}: "${needle.slice(0, 48)}${needle.length > 48 ? '…' : ''}"`,
        src.includes(needle));
    }
  }

  // report
  for (const p of passes) console.log(`  ok    ${p}`);
  for (const f of failures) console.error(`  FAIL  ${f}`);
  console.log(`\n${passes.length} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error('\nThe contract or the code changed; update HYPOTHESIS-CONTRACT.md in BOTH repos or fix the code.');
    process.exit(1);
  }
}

main();
