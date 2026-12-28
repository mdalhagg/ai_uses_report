"use strict";

// Keep synchronous file and SQLite access, and the scanner's cache, off the extension host.
const { parentPort } = require("node:worker_threads");
const scanner = require("./scanner");
const inventory = require("./inventory");

const scans = new Map([
  ["stats", scanner.collectReport],
  ["summary", scanner.collectSummary],
  ["models", inventory.collectDeviceModels],
  ["csv", scanner.exportCsvBuffer],
]);

parentPort.on("message", ({ id, command, options }) => {
  try {
    const scan = scans.get(command);
    if (!scan) throw new Error("طلب فحص غير معروف.");
    parentPort.postMessage({ id, data: scan(options) });
  } catch (err) {
    parentPort.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
});
