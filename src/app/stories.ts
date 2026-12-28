// The card Getting Started leaves beside a demo: what it is in a sentence, and buttons that go to its moments.
import type { StudyView } from "../core/study/study.ts";
import type { ClassicContext } from "./classic-context.ts";
import { element, select, text } from "./dom.ts";

interface Step {
  readonly label: string;
  /** What is then on the screen. */
  readonly text: string;
  /** Where the clock, the camera and the selection go, or an action of the app's. */
  readonly go: StudyView | string | (() => void);
}
interface Story {
  readonly title: string;
  readonly text: string;
  readonly steps: readonly Step[];
  /** Id of the element the card goes on top of; the object tree's pane unless told otherwise. */
  readonly over?: string;
}

/** Another light, or another sensor, in the imagery window. */
const picture = (tab: "optical" | "ir" | "sar", light?: string, hour?: string, event = "") => (): void => {
  select("img-ir-event").value = event;
  if (hour !== undefined) select("img-ir-hour").value = hour;
  if (light) select("img-light").value = light;
  if (light) select("img-light").dispatchEvent(new Event("change", { bubbles: true }));
  element(`img-tab-${tab}`).click();
};

export const STORIES: Readonly<Record<string, Story>> = {
  "free-return.json": {
    title: "Lunar free return",
    text: "Four people fly around the Moon and home in 12 days. The Moon's gravity bends their path back.",
    steps: [
      { label: "Launch", text: "Liftoff from Kennedy at sunset. Orbit is ten minutes away.", go: { startOffsetS: 3600, timeRate: 10, playing: true, selectedId: "launcher", follow: "launcher" } },
      { label: "Behind the Moon", text: "The Moon hides Earth for 44 minutes. Only the lunar relays still reach the crew.", go: { startOffsetS: 252_240, timeRate: 60, playing: true, selectedId: "capsule", follow: "capsule" } },
      { label: "Splashdown", text: "Into the air at 11 km/s, up to 7.8 g, then parachutes to the Atlantic.", go: { startOffsetS: 1_049_300, timeRate: 10, playing: true, selectedId: "capsule", follow: "capsule" } },
    ],
  },
  "leo-imaging-passes.json": {
    title: "LEO imaging passes",
    text: "How often can 20 satellites photograph a city? The lines are a day of passes over Evanston.",
    steps: [
      { label: "Best pass", text: "The day's highest pass: the satellite goes almost straight over Evanston.", go: "best-pass" },
      { label: "Compare designs", text: "Flying at 600 km cuts the longest wait for a picture of Evanston from 22 hours to 5. A wider camera does not.", go: "compare-cases" },
    ],
  },
  "synthetic-imagery.json": {
    title: "Satellite pictures",
    text: "The Suez Canal as a satellite sees it on its next pass.",
    over: "img-setup",
    steps: [
      { label: "By day", text: "Sunlight as it is at the time of the pass.", go: picture("optical", "real") },
      { label: "Low Sun", text: "The same place with the Sun low: long shadows, less light.", go: picture("optical", "low") },
      { label: "Heat by day", text: "The same place in thermal infrared after a day of sunshine: bright is hot. Water stays cool.", go: picture("ir", undefined, "14") },
      { label: "Heat before dawn", text: "After a night without the Sun, the land is colder than the water.", go: picture("ir", undefined, "5") },
      { label: "Fires", text: "Seven fires in the infrared, from a campfire to a fuel explosion 100,000 times as strong. Green ones are found.", go: picture("ir", undefined, "14", "all") },
      { label: "Radar", text: "The same place by radar, which needs no light and sees through cloud. Smooth water is dark.", go: picture("sar") },
    ],
  },
};

/** Returns what shows a scenario's card. It goes when closed or when another scenario is opened. */
export function initStories(context: ClassicContext): (file: string) => void {
  const card = element("story"), steps = element("story-steps"), home = element("object-tree").parentElement!;
  let mission = "";
  const hide = (): void => { card.hidden = true; };
  element("close-story").addEventListener("click", hide, { signal: context.signal });
  context.subscribe(event => { if (event === "mission" && context.getMission().name !== mission) hide(); });
  return file => {
    const story = STORIES[file];
    if (!story) return;
    mission = context.getMission().name;
    (story.over ? element(story.over) : home).prepend(card);
    text("story-title", story.title);
    text("story-text", story.text);
    steps.replaceChildren(...story.steps.map(step => {
      const button = document.createElement("button");
      button.type = "button"; button.className = "btn"; button.textContent = step.label;
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", () => {
        for (const other of steps.children) other.setAttribute("aria-pressed", String(other === button));
        text("story-text", step.text);
        if (typeof step.go === "string") context.runAction(step.go);
        else if (typeof step.go === "function") step.go();
        else context.applyStudyView(step.go);
      });
      return button;
    }));
    card.hidden = false;
  };
}
