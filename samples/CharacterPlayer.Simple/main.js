// Embeds one animated character in the corner of the page with the standalone bundle, which defines the global `CharacterRuntime`.
// The runtime plays the character's own idle animations by itself whenever the character has nothing else to do.

const CHARACTER_URL = 'PandaDemo.acs'; // an ACS file next to this page
const SCALE = 0.5; // the character's size on the page (1 = the size it was drawn at)

const stage = document.getElementById('character');
const host = new CharacterRuntime.BrowserCharacterHost(stage);

host.load(CHARACTER_URL, { scale: SCALE }).then((agent) => {
  stage.style.width = `${agent.character.width * SCALE}px`;
  stage.style.height = `${agent.character.height * SCALE}px`;

  const has = (name) => agent.animations.includes(name);
  // Show the character, then greet, unless its Showing animation already is the greeting.
  agent.show();
  const showing = agent.character.states.get('Showing') ?? [];
  if (has('Greet') && !showing.includes('Greet')) agent.play('Greet');

  // Clicking the character plays Happy (or Wave); clicks while it is still reacting are ignored, so requests never pile up.
  let reaction = null;
  host.onPointer((event) => {
    if (event.type !== 'click' || !event.opaque) return;
    if (reaction && !reaction.isTerminal) return;
    const name = ['Happy', 'Wave'].find(has);
    if (name) reaction = agent.play(name);
  });
}).catch((error) => {
  stage.hidden = true;
  console.error(`The character could not be loaded from ${CHARACTER_URL}:`, error);
});
