// The turn that asks the model to speak first. A call it answers is greeted like a phone picked up; a call it placed, answered in
// silence, is opened: told only "answer it", v25 greeted owners it had called with "How can I help?" (live calls, 2026-12-11).
export const connected = placed => placed
  ? '(You placed this call; it has connected and the person has not spoken yet: open the call.)'
  : '(The call has connected: answer it.)';
