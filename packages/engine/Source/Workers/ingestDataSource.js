import createTaskProcessorWorker from "./createTaskProcessorWorker.js";
import { ingestDataSourceKernel } from "../DataSources/ingestDataSourceKernel.js";

export { ingestDataSourceKernel as _ingestDataSourceKernel };
export default createTaskProcessorWorker(ingestDataSourceKernel);
