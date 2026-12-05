/* Static wiring check: case-detail-with-analytics.html and resource-hub.js carry the SAK hooks. Plain node. */
'use strict';
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function ok(label, cond) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}

const root = path.join(__dirname, '..', '..', '..');
const page = fs.readFileSync(path.join(root, 'case-detail-with-analytics.html'), 'utf8');
const hub = fs.readFileSync(path.join(root, 'modules', 'resource-hub.js'), 'utf8');

ok('sak-core script tag present', page.includes('<script src="modules/sak/sak-core.js"></script>'));
ok('sak-ui script tag present', page.includes('<script src="modules/sak/sak-ui.js"></script>'));
ok('sak-ui loads after jspdf autotable', page.indexOf('modules/sak/sak-ui.js') > page.indexOf('libs/jspdf.plugin.autotable.min.js'));
ok('evidence type option sak', page.includes('<option value="sak">Sexual Assault Kit (SANE)</option>'));
ok('type label and icon for sak', page.includes("sak: 'Sexual Assault Kit'") && page.includes("sak: '🧪'"));
ok('persist hook registered', page.includes('SakCore.setPersistHook(_sakPersist)'));
ok('sak-changed listener registered', page.includes("addEventListener('viper-sak-changed'"));
ok('card shows deadline badge', page.includes("SakUI.deadlineBadge(item.kit)"));
ok('inline view renders kit panel', page.includes('SakUI.renderKitPanel(evidence, currentCase.caseNumber)'));
ok('edit routes kits to dialog', page.includes("if (evidence.type === 'sak') { openSakKitDialog(evidence.id); return; }") || page.includes("if (evidence.type === 'sak') { openSakKitDialog(evidenceId); return; }"));

function between(a, b) {
    const i = page.indexOf(a);
    const j = page.indexOf(b, i + 1);
    return i < 0 || j < 0 ? '' : page.slice(i, j);
}
const delBody = between('async function deleteEvidence(evidenceId)', 'async function viewEvidenceInline(evidenceId)');
ok('delete path removes kit tasks', delBody.includes('SakCore.removeKitTasks(ev.id)'));
ok('delete path reloads task list', delBody.includes('loadCaseTasks()'));
ok('delete path is after the evidence write', delBody.indexOf('localStorage.setItem(\'viperCaseEvidence\'') < delBody.indexOf('removeKitTasks'));

const saveBody = between('async function saveEvidence(event)', 'function _provStampEdits');
ok('generic save never writes a kit', saveBody.indexOf("if (type === 'sak')") > 0 && saveBody.indexOf("if (type === 'sak')") < saveBody.indexOf("const tag = document.getElementById('evidenceTag')"));
ok('generic edit preserves kit items', page.includes("if (evidence && evidence.type !== 'sak') {"));

const hookBody = between('function _sakPersist(caseNumber, list)', 'function onEvidenceTypeChange(val)');
ok('persist hook uses provenance stamp', hookBody.includes("_provStampEdits('viperCaseEvidence', caseEvidence)"));
ok('persist hook writes storage', hookBody.includes("localStorage.setItem('viperCaseEvidence'"));

ok('resource hub exposes openTab', hub.includes('window.ResourceHub = Object.assign(window.ResourceHub || {}') && hub.includes('openTab: function (resId)'));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
