# How we used AI to build Ko-Rema

We built Ko-Rema during ETHGlobal Agentic Markets with AI coding assistants, and we want the commit history to be easy to read.

## The first five commits

The first five commits (`15fa13e` to `b33184a`) all landed on Dec 4 at 23:41 UTC. We worked on the first version locally in Gemini (Antigravity), which was not connected to GitHub. Our first session there started at 23:16 UTC the same evening. It began with research on the idea against the judging criteria and a check for existing projects, and then Gemini scaffolded the project from our spec. We pushed that scaffold in one go, split by area: shared types, contracts, agent core, agent loops, and web app.

About 15,900 of the lines in the first commit are `package-lock.json`. The rest of that first version was a starting point, and very little of it survived unchanged.

## Everything after that

Every commit after the first five is a small, separate step that we pushed as we went. Some examples:

- the contracts, HCS topics and pools deployed on Hedera testnet;
- the real SaucerSwap QuoterV2 pricing and the cost to fake;
- the AI defense decisions that run on chain;
- the ENSv2 rulebook, credit names and Enhanced Access Control;
- HCS-10 and x402;
- the mainnet run;
- the UI redesign;
- many fixes we found by using the live app.

`git log` shows each one.

## Who did what

- **We decided:** the idea, the design of the safety rules, and which sponsor tech does which job. We also tested every on chain path ourselves and checked every number in the README against HashScan.
- **AI coding assistants (Gemini in Antigravity, then Claude Code):** wrote and refactored code to our instructions, reviewed the code, and helped draft the docs.
- **The product itself:** GLM (by Z.ai) is the agent's own model. It proposes loan terms and judges whether a price move is real. Fixed rules check every decision it makes.
- **The demo video:** the voice over was made with ElevenLabs.
