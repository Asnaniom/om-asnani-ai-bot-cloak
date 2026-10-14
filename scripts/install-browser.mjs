import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.CLOAKBROWSER_CACHE_DIR ||= path.join(root, 'browser-cache');
process.env.CLOAKBROWSER_AUTO_UPDATE = 'false';
const {ensureBinary} = await import('cloakbrowser');
console.log('Browser installed:', await ensureBinary());
