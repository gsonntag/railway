// Railyard in a comment is fine.
interface RailyardHost { removeRailyard(): void }
const ok = ['railyard-relay', '~/.railyard', 'RAILYARD_PI_PATH', 'railyard://workspace'];
const a = 'Quit Railyard';
const b = `Railyard is ${ok.length}`;
const c = <p title="Railyard">x</p>;
const d = <p>Hello Railyard</p>;
export { a, b, c, d };
