'use strict';

const fs = require('fs');
const path = require('path');

function label(value, fallback) {
    return String(value || '').replace(/[\\/<>:"|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ').trim().slice(0, 48).replace(/[. ]+$/g, '') || fallback;
}

// Reuse the original folder after an entity/type edit. Never rename or move
// older productions: records can legitimately point to both layouts.
function productionDirectory(root, { warrantId, issuedTo, warrantType } = {}, create = true) {
    if (warrantId === undefined || warrantId === null || warrantId === '') return root;
    const id = String(warrantId);
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Invalid warrant ID');
    const suffix = ` - ${id}`;
    let found;
    if (fs.existsSync(root)) {
        found = fs.readdirSync(root, { withFileTypes: true })
            .find(entry => entry.isDirectory() && !entry.isSymbolicLink() && entry.name.endsWith(suffix));
    }
    const dir = path.join(root, found ? found.name
        : `${label(issuedTo, 'Warrant')} - ${label(warrantType, 'Production')}${suffix}`);
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid production directory');
    if (create) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

module.exports = { productionDirectory };
