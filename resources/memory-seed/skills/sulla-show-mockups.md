---
slug: sulla-show-mockups
label: Create and show branded HTML mockup options
trigger_when: When the human wants several UI directions, hero variations, a brand-matched restyle, or a mockup opened for review before implementation.
trigger_actions: [make mockups, compare design options, create hero variations, match a brand, show HTML mockups]
trigger_phrases: [show me three mockups, ten hero variations, restyle this to match our brand, open the mockup in my browser, pick a design option, build option two, option two, I like this option, build it into the real app, pick a design]
scope: [sulla-agents, tool-browser, sulla-files]
---

**When:** Use this before product UI work. The `designer` makes self-contained static HTML and does not edit product code. A design pick is a human taste decision.

**Do:**
1. Find the real design inputs: existing token CSS, schema or field definitions, brand assets, current screenshots, target users, and the decision the screen supports. Do not substitute a generic theme when these exist.
2. Find the existing project folder in Files and use it for finished mockup options. Keep intermediate drafts in your own container's working directory or `/tmp`.
3. Confirm the specialist is available: `sulla agents/directory '{"slug":"designer"}'`. Launch with exact inputs and ask it to save the finished HTML options in the Files project folder, not to a shared VM checkout.
4. Open each saved option with `sulla files/open '{"path":"<Files-relative-path>"}'`. Confirm it is self-contained, uses realistic data and actual fields, matches the supplied brand tokens, and differs in layout or interaction rather than color alone. Ten hero options may live on one clearly labeled HTML page.
5. Ask for the taste decision once with `ask_user_question`, listing the options and recommending one with a short reason. Record the selected option, its exact Files path, and requested changes. Do not infer a pick from silence.
6. Only after the pick, brief the coding owner to implement the selected file in the real app. Link `sulla-spawn-and-manage-agents`; include product repo, real component paths, selected Files path, constraints, and acceptance checks. The designer itself never wires product code.

**Check:** Every option opens in Files; brand tokens and schema match the real inputs; options are meaningfully different; the human's explicit pick is recorded before implementation.

**Cleanup:** Keep the finished mockups in Files. Remove only your own intermediate files from your container; it is pruned after the job ends.

**Don't:**
- Don't serve mockups with Docker, nginx, or a local web server; show the saved Files document with `sulla files/open`.
- Don't let the mockup agent edit product source or open a PR.
- Don't call a color swap a new design direction.
- Don't build an unselected option into the app.
- Don't expose a preview beyond Files unless the human asked and access is protected.
