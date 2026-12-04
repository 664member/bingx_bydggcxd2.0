// Downloads every background listed in config/backgrounds.json into
// fixtures/backgrounds so rendering never depends on the network.
const path = require('path');
const { BackgroundLibrary } = require('../lib/backgrounds');

async function main() {
    const root = path.resolve(__dirname, '..');
    const library = new BackgroundLibrary({
        configPath: path.join(root, 'config', 'backgrounds.json'),
        cacheDir: path.join(root, 'fixtures', 'backgrounds'),
    });

    console.log(`backgrounds: ${library.count('positive')} positive, ${library.count('negative')} negative`);
    const items = await library.ensureAll();
    for (const item of items) {
        const size = require('fs').statSync(item.file).size;
        console.log(`ok ${item.kind}#${item.index} ${size} bytes`);
    }
    console.log(`backgrounds ready: ${items.length}`);
}

main().catch((error) => { console.error('FATAL:', error.message); process.exit(1); });
