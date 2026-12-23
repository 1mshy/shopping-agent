// Whether a text shows anything: what the server's reply check takes for unseen
// (apps/server chat/reply.ts `UNSEEN`) and white space do not. Only ever used to say so in words; what
// is stored or sent is the server's to decide.
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}\p{Cc}\s\u2800]/gu;

export const showsSomething = (text: string): boolean => text.replace(UNSEEN, '') !== '';
