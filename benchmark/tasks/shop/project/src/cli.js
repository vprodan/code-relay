import { stockList } from './catalog.js';
import { salesReport } from './report.js';
import { loadShop } from './store.js';

const COMMANDS = {
  report: ({ orders }) => salesReport(orders),
  stock: ({ products }) => stockList(products).map(({ name, stock }) => `${name}: ${stock}`),
};

const [name, ...args] = process.argv.slice(2);
const command = Object.hasOwn(COMMANDS, name || '') ? COMMANDS[name] : null;
if (!command) {
  console.error(`Usage: node src/cli.js ${Object.keys(COMMANDS).join('|')}`);
  process.exitCode = 1;
} else {
  console.log(command(loadShop(), args).join('\n'));
}
