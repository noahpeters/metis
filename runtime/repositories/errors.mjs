export class AdapterError extends Error {constructor(code){super(code);this.code=code;}}
export const check=(condition,code)=>{if(!condition)throw new AdapterError(code);};
