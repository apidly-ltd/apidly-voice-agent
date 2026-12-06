// Usage: node --env-file-if-exists=.env scripts/doctor.mjs   (or: npm run doctor)
import { formatReport, runDoctor } from "../src/doctor.js";

const result = await runDoctor(process.env);
console.log(formatReport(result));
process.exitCode = result.failed ? 1 : 0;
