// The turn that asks the model to speak first. A call it answers is greeted like a phone picked up; a call it placed is opened, whether
// answered in silence or with a hello (`placed` 'hello'): told only "answer it", v25 greeted owners it had called with "How can I help?"
// (live calls, 2026-12-11), and one that heard only the callee's "Hello?" said "Thanks for calling back" (2026-12-14). A short first
// turn can be a call gate or a recording, not a person: told "the person just answered", a model said "Hi, is this Catherine?" to
// "Press any key to continue." before pressing a key (2026-12-16), so the turn leaves what answered to what it heard.
export const connected = placed => placed === 'hello'
  ? '(You placed this call and the line just answered with what you heard: a person, open the call; a recording or a call gate, handle it as your instructions say.)'
  : placed
    ? '(You placed this call; it has connected and the person has not spoken yet: open the call.)'
    : '(The call has connected: answer it.)';
