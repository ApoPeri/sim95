// The trade-study reel's cut list, in order, each shot running `to` a moment of the film.
/** Beats of the opening arpeggio, and of the drums from the drop on. */
export const DROP = 30, arpeggio = (beat: number) => beat * 0.72465, drums = (beat: number) => DROP + beat * 0.73875, LENGTH = 60;
export const cuts = ({ FILM, IMAGERY, NEW, REEL, SHOW }: { FILM: string; IMAGERY: string; NEW(n: string): string; REEL(n: string): string; SHOW(n: string): string }) => [
  // Ends on the eye shut to a line, which the horizon takes over.
  { name: "login", src: NEW("login"), in: 0.35, out: 4.9, to: arpeggio(5) },
  { name: "sunrise from orbit", src: FILM, in: 11.2, out: 13.0, to: arpeggio(7), lift: 1.15 },
  { name: "design a constellation", src: REEL("02-design"), in: 3.7, out: 8.0, to: arpeggio(10) },
  { name: "drag its inclination down", src: SHOW("s2-tilt"), in: 3.1, out: 5.05, to: arpeggio(11), lift: 1.15 },
  { name: "and back", src: SHOW("s2-tilt"), in: 7.05, out: 8.75, to: arpeggio(12), lift: 1.15 },
  { name: "sweep: run", src: NEW("sweep"), in: 0.5, out: 3.3, to: arpeggio(13) },
  { name: "sweep: 245 designs", src: NEW("sweep"), in: 3.3, out: 18.4, to: arpeggio(15) },
  { name: "sweep: narrow and pick", src: NEW("sweep"), in: 18.4, out: 24.3, to: arpeggio(18) },
  { name: "sweep: fly the pick", src: NEW("sweep"), in: 24.3, out: 28.0, to: arpeggio(20) },
  // From the program to a page: </>, Copy, paste, and it is live.
  { name: "embed: copy", src: NEW("embed-copy"), in: 1.2, out: 3.75, to: arpeggio(23) },
  { name: "embed: paste into the page", src: NEW("embed-paste"), in: 1.1, out: 4.75, to: arpeggio(28) },
  { name: "study page: altitude", src: NEW("study-altitude"), in: 1.6, out: 5.0, to: arpeggio(30) },
  { name: "electric spiral", src: FILM, in: 58.7, out: 67.0, to: 24.5, lift: 1.12 },
  { name: "the spiral's budgets", src: NEW("spiral"), in: 0.7, out: 3.3, to: 25.9 },
  { name: "leaving Earth", src: FILM, in: 67.0, out: 70.6, to: 27.5, lift: 1.12 },
  { name: "captured at the Moon", src: FILM, in: 70.6, out: 74.8, to: DROP, lift: 1.12 },
  // The drums come in.
  { name: "cislunar orbit families", src: FILM, in: 78.6, out: 83.9, to: drums(4), lift: 1.15 },
  { name: "Earthrise", src: FILM, in: 91.5, out: 99.0, to: drums(8), lift: 1.1 },
  { name: "catalog: pick Starlink", src: NEW("catalog"), in: 0.7, out: 3.88, to: drums(10) },
  { name: "catalog: 10,573 in the sky", src: NEW("catalog"), in: 3.9, out: 7.6, to: drums(13) },
  // Near silence, then the full beat.
  { name: "eclipse", src: FILM, in: 108.4, out: 111.2, to: drums(16), lift: 1.1 },
  { name: "four passes imaged live", src: NEW("live"), in: 1.7, out: 6.3, to: drums(20) },
  { name: "route through the mesh", src: FILM, in: 49.2, out: 52.2, to: drums(22), lift: 1.15 },
  { name: "sensors over cities", src: SHOW("s4-close"), in: 2.0, out: 3.4, to: drums(23), lift: 1.1 },
  { name: "coverage", src: REEL("06-coverage"), in: 0.9, out: 9.4, to: drums(26) },
  // Vantor's photograph, then the simulated one wiped over it.
  { name: "real and simulated spacecraft", src: IMAGERY, in: 3.0, out: 7.3, to: drums(30) },
  { name: "port by camera and radar", src: IMAGERY, in: 42.9, out: 46.6, to: drums(32) },
  { name: "study page: crosslinks", src: REEL("05-webpage-network"), in: 6.0, out: 8.4, to: drums(33) },
  { name: "study page: power and thermal", src: NEW("study-bus"), in: 2.6, out: 4.85, to: drums(34) },
  { name: "study page: planes and phasing", src: NEW("study-altitude"), in: 8.4, out: 11.0, to: drums(35) },
  { name: "study page: deployment", src: NEW("study-deploy"), in: 0.9, out: 3.9, to: drums(36) },
  { name: "everything in orbit", src: FILM, in: 27.0, out: 40.0, to: LENGTH, lift: 1.2 },
];
