import { parentPort, workerData } from "node:worker_threads";
import { withVectorIndexLock } from "../../dist/storage/vector-index.js";

const { paths, gate } = workerData;
parentPort.postMessage("ready");
Atomics.wait(gate, 0, 0, 10000);
try {
  await withVectorIndexLock(paths, () => {
    parentPort.postMessage("acquired");
    Atomics.wait(gate, 1, 0, 10000);
  });
} catch (error) {
  parentPort.postMessage(error.code);
}
