// The turn that asks the model to speak first. A call it answers is greeted like a phone picked up; a call it placed is opened, whether
// answered in silence or with a hello (`placed` 'hello'): told only "answer it", v25 greeted owners it had called with "How can I help?"
// (live calls, 2026-12-11), and one that heard only the callee's "Hello?" said "Thanks for calling back" (2026-12-14).
export const connected = placed => placed === 'hello'
  ? '(You placed this call and the person just answered: open the call.)'
  : placed
    ? '(You placed this call; it has connected and the person has not spoken yet: open the call.)'
    : '(The call has connected: answer it.)';
