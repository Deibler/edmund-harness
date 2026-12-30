---
"edmund-harness": minor
---

Work given to sub-agents is a job now: one to eight helpers with a name, a role and a brief, who share a channel. They post findings with the evidence and the source, claim parts, ask questions and go on with a best guess, and hand their work in with a tool call. The assistant hears of questions and blockers at once, of findings together, and of the end once, with every result written out.

It can answer a helper while it works, give it another task in the middle of a step, and send more to one that has finished, which carries on from where it left off. A helper can wait for another to finish, triggers say what else happens by itself, and one can start as a copy of the conversation. `edmund agents channel`, `post` and `stop` do the same from the terminal. A job handed over from a FaceTime call starts with the settings it needs.

The website has a page for each job: the team as it starts, waits and hands over, the channel they talk in, and each helper on its own. A job somebody asked for comes with a link to that page. Any link to the website that he texts to a person signs them in with one press, with a code under it for a browser that asks, and works once within a day (`[webchat] link_minutes`, which was 30). Links to jobs stop when nobody opens them or when someone says they do not want them.

A group chat can have such links too (`[webchat] groups`, off by default). Theirs opens for everyone in the group for a week, on a page with that group's tasks and nothing else, where nothing can be changed and nobody is signed in.

`start_job`, `post_to_job`, `redirect_helper`, `mark_wrong`, `read_job` and `stop_job` replace `spawn_agent`, `spawn_team`, `list_agents`, `read_agent_result`, `read_team_results`, `cancel_agent`, `handoff_current_work`, `deep_research` and the rest of the old agent tools.
