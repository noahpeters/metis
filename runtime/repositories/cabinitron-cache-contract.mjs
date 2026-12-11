import {cabinitronRepository} from '../../src/repository-adapters/ui-evidence.mjs';

export const isCabinitron=source=>source?.adapter==='artifacts'&&source.repository===cabinitronRepository;
export const manifestByteLimit=512*1024;
