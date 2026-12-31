# Glossary

## Voice calls

| Term       | Meaning                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------ |
| Voice call | A live audio conversation bound to one thread. It stays bound to that thread until hung up.      |
| Voice      | The realtime model that talks with the user on a voice call and answers small requests itself.   |
| Agent      | On a voice call, the thread's own provider agent, which does the call's real work.               |
| Handoff    | The voice asking the agent to do something. Each handoff is one agent turn in the call's thread. |
