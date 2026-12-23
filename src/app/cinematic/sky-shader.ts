// One picture of everything natural (Sun, sky, Earth with its air and clouds, Moon with its
// mountains), traced per pixel in linear HDR light, writing true depth so the simulator's own
// objects are hidden by worlds correctly. Lengths are Earth radii throughout.
export const backdropVertex = /* glsl */ `void main() { gl_Position = vec4(position.xy, 1.0, 1.0); }`;

export const backdropFragment = /* glsl */ `
precision highp float; precision highp sampler2D;
#define PI 3.141592653589793
const float KM = 1.0 / 6378.137;
uniform vec2 resolution, jitter;
uniform vec3 right, up, forward; uniform vec2 tangent; uniform float nearZ, farZ, seed, pixelAngle;
uniform vec3 eyeE, sunE; uniform mat3 toE;          // Earth-fixed axes, polar radius stretched to 1
uniform vec3 eyeM, sunM, earthM; uniform mat3 toM; uniform float moonR; uniform bool moonOn, moonRelief;
uniform vec3 sunDir, moonDirE; uniform float sunAngular, sunGain;
uniform vec3 fillLight; uniform float zodiac, ring, scatterGain, airScale, cloudGain, cityGain, nightGain, airglow, milky, surfaceGain, moonExaggeration, detail;
uniform vec3 moonLight, earthshine;                  // sunlight reaching the Moon (red inside Earth's shadow); light from Earth
uniform float dayWidth, moonWidth, groundLift;       // texels round the body; lunar ground under the eye, above the mean sphere
uniform sampler2D dayMap, nightMap, cloudMap, airLut, moonMap, moonNormal, moonHeight, galaxyMap;

float hash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }
float noise(vec3 x) { vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x), mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x), mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z); }
const mat3 TURN = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);
float fbm(vec3 p, int octaves) { float s = 0.0, w = 0.5; for (int i = 0; i < octaves; i++) { s += w * noise(p); p = TURN * p * 2.07; w *= 0.5; } return s; }
vec2 uvOf(vec3 n) { return vec2(0.5 + atan(-n.z, n.x) / (2.0 * PI), 0.5 + asin(clamp(n.y, -1.0, 1.0)) / PI); }
/** Mip level for a footprint (radii) on a map of the whole body. */
float lodOf(float footprint, float width) { return max(0.0, log2(max(1e-9, footprint) * width / (2.0 * PI))); }
/** Near and far crossings of a sphere about the origin; x > y when missed. Stable from far away. */
vec2 sphere(vec3 o, vec3 d, float r) { float b = dot(o, d); vec3 c = o - b * d; float h = r * r - dot(c, c); if (h < 0.0) return vec2(1e9, -1e9); h = sqrt(h); return vec2(-b - h, -b + h); }

// --- Air: Rayleigh, Mie and ozone, singly scattered along the ray, sunlight reddened by the way it came. ---
const vec3 RAYLEIGH = vec3(5.802, 13.558, 33.1) * 1e-3 / KM, OZONE = vec3(0.650, 1.881, 0.085) * 1e-3 / KM;
const float MIE = 3.996e-3 / KM, MIE_OUT = 4.440e-3 / KM, TOP_KM = 100.0;
vec3 airDensity(float h) { float km = max(h, 0.0) / (KM * airScale); return vec3(exp(-km / 8.0), exp(-km / 1.2), max(0.0, 1.0 - abs(km - 25.0) / 15.0)); }
/** Sunlight left at a point: through the air, and past the edge of the Earth. */
vec3 sunAt(vec3 p) {
  float r = max(length(p), 1.00001), mu = dot(p, sunE) / r, top = 1.0 + TOP_KM * KM * airScale;
  float horizon = -sqrt(max(0.0, 1.0 - 1.0 / (r * r)));
  float seen = smoothstep(horizon - sunAngular * 1.4, horizon + sunAngular * 1.4, mu);
  if (seen <= 0.0) return vec3(0.0);
  r = min(r, top); mu = max(mu, horizon);
  float H = sqrt(top * top - 1.0), rho = sqrt(max(0.0, r * r - 1.0)), d = max(0.0, -r * mu + sqrt(max(0.0, r * r * (mu * mu - 1.0) + top * top)));
  float low = top - r, high = rho + H;
  return seen * texture(airLut, vec2((d - low) / max(1e-7, high - low), rho / H)).rgb;
}
void march(vec3 o, vec3 d, float t0, float t1, bool ground, inout vec3 light, inout vec3 through) {
  float closest = clamp(-dot(o, d), t0, t1), mu = dot(d, sunE), g = 0.80;
  float rayleigh = 3.0 / (16.0 * PI) * (1.0 + mu * mu), mie = 3.0 / (8.0 * PI) * (1.0 - g * g) * (1.0 + mu * mu) / ((2.0 + g * g) * pow(max(1e-4, 1.0 + g * g - 2.0 * g * mu), 1.5));
  // The Sun's own aureole: a much sharper forward lobe from the largest droplets.
  mie += 0.10 * 3.0 / (8.0 * PI) * (1.0 - 0.9604) * (1.0 + mu * mu) / (2.9604 * pow(max(1e-5, 1.9604 - 1.96 * mu), 1.5));
  const int N = 22; float shift = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + seed * 0.61803399);
  for (int side = 0; side < 2; side++) {
    float len = side == 0 ? closest - t0 : t1 - closest; if (len < 1e-7) continue;
    for (int i = 0; i < N; i++) {
      float a, b, m;
      if (side == 0) { a = float(N - i) / float(N); b = float(N - i - 1) / float(N); m = mix(a, b, shift); }
      else { a = float(i) / float(N); b = float(i + 1) / float(N); m = mix(a, b, shift); }
      float dt = abs(a * a - b * b) * len, t = side == 0 ? closest - m * m * len : closest + m * m * len;
      vec3 p = o + d * t, density = airDensity(length(p) - 1.0) / airScale;
      vec3 out_ = RAYLEIGH * density.x + MIE_OUT * density.y + OZONE * density.z, step_ = exp(-out_ * dt);
      vec3 sun = sunAt(p);
      // Light scattered more than once, roughly: an even glow that follows the Sun down.
      float height = dot(normalize(p), sunE);
      vec3 many = vec3(0.075, 0.105, 0.150) * smoothstep(-0.20, 0.35, height);
      vec3 scattered = PI * (sun * (RAYLEIGH * density.x * rayleigh + MIE * density.y * mie) + many * (RAYLEIGH * density.x + MIE * density.y) * 0.32);
      light += through * scattered * scatterGain * (1.0 - step_) / max(out_, vec3(1e-6)); through *= step_;
    }
  }
}
/** The faint green skin of the night: oxygen glowing 90 km up. */
vec3 glowSkin(vec3 o, vec3 d, float end) {
  float path = 0.0;
  for (int i = 0; i < 4; i++) {
    float inner = 1.0 + (86.0 + float(i) * 2.6) * KM * airScale, outer = inner + 2.6 * KM * airScale;
    vec2 a = sphere(o, d, outer), b = sphere(o, d, inner);
    float whole = max(0.0, min(a.y, end) - max(a.x, 0.0)), hollow = b.x < b.y ? max(0.0, min(b.y, end) - max(b.x, 0.0)) : 0.0;
    path += max(0.0, whole - hollow) * (i == 1 || i == 2 ? 1.0 : 0.5);
  }
  vec3 p = normalize(o + d * max(0.0, -dot(o, d)));
  float night = 1.0 - smoothstep(-0.30, 0.0, dot(p, sunE));
  return vec3(0.30, 0.95, 0.42) * path / airScale * night * airglow;
}

float coverage(vec3 n, float lod) { return texture(cloudMap, uvOf(n)).r * 0.0 + textureLod(cloudMap, uvOf(n), lod).r; }
float cloudAt(vec3 n, float lod, float fine) {
  float c = coverage(n, lod);
  if (fine > 0.0) { vec3 q = n * 900.0; float f = fbm(q + 3.0 * fbm(q * 0.31, 3), 5); c += (f - 0.5) * 0.85 * fine * smoothstep(0.03, 0.35, c) * (1.0 - 0.45 * c); }
  return clamp(c, 0.0, 1.0);
}
/** Clouds seen at a unit point: colour and opacity. */
vec4 clouds(vec3 n, vec3 view, float footprint) {
  float lod = lodOf(footprint, 8192.0), fine = detail * (1.0 - smoothstep(1.5 * KM, 9.0 * KM, footprint));
  float c = cloudAt(n, lod, fine), alpha = smoothstep(0.10, 0.80, c) * cloudGain;
  if (alpha < 0.002) return vec4(0.0);
  float mu = dot(n, sunE);
  vec3 toward = normalize(sunE - n * mu + 1e-6), shade = vec3(0.0);
  float reach = max(footprint * 1.4, 3.2 * KM);
  // Relief: tops facing a low Sun are lit, and tall cloud shades what lies behind it.
  float ahead = cloudAt(normalize(n + toward * reach), lod, fine), behind = cloudAt(normalize(n - toward * reach), lod, fine);
  float slope = (behind - ahead) * 7.5 * KM / reach * 0.9, low = 1.0 - smoothstep(0.05, 0.6, abs(mu));
  float shadow = 0.0; for (int i = 1; i <= 4; i++) { float s = float(i) * reach * 2.4; shadow += max(0.0, cloudAt(normalize(n + toward * s), lod + 0.5, 0.0) - c - s * max(mu, 0.0) / (9.0 * KM)); }
  float lit = clamp(mu + slope * (0.35 + 1.2 * low), 0.0, 1.2) * exp(-2.2 * shadow * low) + 0.10 * smoothstep(-0.05, 0.2, mu);
  // Lit from the far side, thin edges let light through.
  float forwardLight = pow(max(dot(-view, sunE), 0.0), 6.0) * (1.0 - alpha) * 1.6;
  vec3 sun = sunAt(n * (1.0 + 9.0 * KM * airScale));
  vec3 colour = vec3(1.08, 1.09, 1.12) * (sun * (lit + forwardLight * smoothstep(-0.06, 0.1, mu)) + vec3(0.10, 0.15, 0.24) * smoothstep(-0.14, 0.4, mu));
  colour += vec3(0.55, 0.68, 1.0) * max(0.0, dot(n, moonDirE)) * nightGain * 1.7;
  return vec4(colour, alpha);
}
vec3 surface(vec3 n, vec3 view, float footprint, out float water) {
  vec2 uv = uvOf(n); float lod = lodOf(footprint, dayWidth), mu = dot(n, sunE);
  vec3 day = textureLod(dayMap, uv, lod).rgb;
  water = smoothstep(0.10, 0.24, day.b - day.r * 1.5);
  day = mix(day * mix(vec3(dot(day, vec3(0.3, 0.6, 0.1))), vec3(1.0), 1.15) * vec3(0.98, 0.95, 0.88), vec3(0.010, 0.030, 0.062) + day * vec3(0.10, 0.16, 0.20), water);
  vec3 sun = sunAt(n * (1.0 + 0.5 * KM));
  vec3 toward = normalize(sunE - n * mu + 1e-6);
  float shadow = cloudAt(normalize(n + toward * min(9.0 * KM / max(mu, 0.06), 0.02)), lod + 0.7, 0.0);
  sun *= 1.0 - 0.75 * smoothstep(0.12, 0.8, shadow) * min(1.0, cloudGain);
  vec3 light = day * surfaceGain * (sun * max(mu, 0.0) + vec3(0.05, 0.085, 0.15) * smoothstep(-0.12, 0.4, mu));
  // The Sun's road on the sea, roughened by wind.
  vec3 halfway = normalize(sunE - view); float a2 = 0.022, nh = max(dot(n, halfway), 0.0), dd = nh * nh * (a2 - 1.0) + 1.0;
  float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(-view, halfway), 0.0), 5.0);
  light += water * sun * a2 / (PI * dd * dd) * fresnel * 0.30 * smoothstep(0.0, 0.05, mu) * PI / 4.0 / max(0.25, dot(n, -view));
  // Cities. The map is soft up close, so fine noise breaks each blot into streets and towns.
  vec3 city = textureLod(nightMap, uv, lod).rgb; float power = max(0.0, dot(city, vec3(0.4, 0.4, 0.2)) - 0.012);
  float near_ = detail * (1.0 - smoothstep(0.8 * KM, 6.0 * KM, footprint));
  if (near_ > 0.0 && power > 0.0) { float grain = noise(n * 5200.0) * noise(n * 11000.0 + 7.0) * 4.0; power *= mix(1.0, grain * grain * 1.1, near_ * 0.85); }
  light += (vec3(1.0, 0.60, 0.26) * power + vec3(1.0, 0.86, 0.66) * power * power * 6.0) * cityGain * (1.0 - smoothstep(-0.14, 0.02, mu));
  light += (vec3(0.010, 0.018, 0.040) + mix(vec3(dot(day, vec3(0.3, 0.6, 0.1))), day, 0.45) * vec3(0.42, 0.62, 1.0)) * max(0.0, dot(n, moonDirE)) * nightGain;
  return light;
}

// --- Moon ---
float reliefAt(vec3 n, float lod) { return (textureLod(moonHeight, uvOf(n), lod).r - 0.5) * 22.0 * KM * moonExaggeration; }
float craters(vec3 p) { float h = 0.0; vec3 i = floor(p), f = fract(p); for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) for (int z = -1; z <= 1; z++) {
  vec3 g = vec3(x, y, z); vec3 o = vec3(hash(i + g), hash(i + g + 31.7), hash(i + g + 71.3)); float r = 0.16 + 0.34 * pow(hash(i + g + 11.1), 3.0), d = length(g + o - f) / r;
  h += r * (d < 1.0 ? d * d - 0.72 : 0.28 * exp(-(d - 1.0) * 4.5)) * step(d, 2.4); } return h; }
float fineRelief(vec3 n, float footprint) { float h = 0.0, f = 700.0, a = 1.0 / 700.0; for (int i = 0; i < 4; i++) { float fade = 1.0 - smoothstep(0.12, 0.5, footprint / moonR * f); if (fade <= 0.0) break; h += craters(n * f + float(i) * 13.7) * a * 0.075 * fade; f *= 2.6; a /= 2.6; } h *= detail; h += (fbm(n * 2600.0, 4) - 0.5) * 0.00010 * detail * (1.0 - smoothstep(0.0003, 0.0012, footprint / moonR)); return h * moonR; }
float moonHit(vec3 o, vec3 d) {
  float peak = moonRelief ? 8.0 * KM * moonExaggeration : 0.0; vec2 shell = sphere(o, d, moonR + peak);
  if (shell.y < 0.0 || shell.x > shell.y) return -1.0;
  float t = max(shell.x, 0.0); if (!moonRelief) return shell.x;
  float last = t;
  for (int i = 0; i < 260; i++) {
    vec3 p = o + d * t; float r = length(p), clear = r - moonR - reliefAt(p / r, lodOf(t * pixelAngle / moonR, 4096.0));
    if (clear < t * pixelAngle * 0.3) { float a = last, b = t; for (int k = 0; k < 6; k++) { float m = 0.5 * (a + b); vec3 q = o + d * m; float s = length(q); if (s - moonR - reliefAt(q / s, 0.0) < 0.0) b = m; else a = m; } return b; }
    last = t; t += max(clear * 0.45, t * pixelAngle * 0.6 + 0.02 * KM); if (t > shell.y) return -1.0;
  }
  return t > shell.y - 1e-5 ? -1.0 : t;
}
vec3 moonColour(vec3 p, vec3 d, float t) {
  vec3 n = normalize(p), view = -d; float footprint = t * pixelAngle, lod = lodOf(footprint / moonR / sqrt(max(0.06, dot(n, view))), moonWidth); vec2 uv = uvOf(n);
  vec3 east = normalize(cross(vec3(0.0, 1.0, 0.0), n) + vec3(1e-6, 0.0, 0.0)), north = cross(n, east);
  vec3 s = textureLod(moonNormal, uv, max(0.0, lod - 1.0)).xyz * 2.0 - 1.0; vec2 slope = -s.xy / max(0.3, s.z) * moonExaggeration;
  if (moonRelief) { float e = max(footprint * 0.7, 0.05 * KM); float h = fineRelief(n, footprint); slope += vec2(fineRelief(normalize(n + east * e / moonR), footprint) - h, fineRelief(normalize(n + north * e / moonR), footprint) - h) / e; }
  vec3 bump = normalize(n - east * slope.x - north * slope.y);
  vec3 albedo = textureLod(moonMap, uv, lod).rgb; albedo = pow(albedo, vec3(1.25)) * vec3(0.62, 0.615, 0.62);
  float sun = max(dot(bump, sunM), 0.0), eye = max(dot(bump, view), 0.05), lit = 0.0;
  if (sun > 0.0) {
    lit = 1.0;
    if (moonRelief) { float reach = 0.35 * KM; float slack = 1.0; for (int i = 0; i < 56; i++) { vec3 q = p + n * 0.05 * KM + sunM * reach; float r = length(q), clear = r - moonR - reliefAt(q / r, 0.5); if (r > moonR + 8.0 * KM * moonExaggeration) break; slack = min(slack, 0.5 + 0.5 * clear / (reach * sunAngular * 1.5)); if (slack <= 0.0) break; reach += max(0.4 * KM, abs(clear) * 0.7); } lit = smoothstep(0.0, 1.0, clamp(slack, 0.0, 1.0)); }
    else lit = smoothstep(-0.02, 0.03, dot(n, sunM));
  }
  // Dust scatters back the way light came: a flat full disc and a hard terminator.
  float dust = 2.0 * sun / (sun + eye) * mix(1.0, sun, 0.35);
  return albedo * (moonLight * dust * lit + earthshine * max(0.0, dot(bump, earthM) * 0.8 + 0.2) + fillLight * (0.25 + 0.75 * clamp(dot(bump, normalize(sunM + n * 0.35)), 0.0, 1.0)));
}

// --- Stars' unresolved light: the Milky Way, on its true plane, with its bright heart in Sagittarius. ---
// Read from the sky dome's map (stored as a square root); only its finest grain is made on the spot.
vec3 galaxy(vec3 v) { vec3 stored = textureLod(galaxyMap, uvOf(v), 0.0).rgb; return stored * stored * 2.6 * (0.75 + 0.5 * noise(v * 260.0) * noise(v * 470.0) * 2.0); }

void main() {
  vec2 p = ((gl_FragCoord.xy + jitter) / resolution * 2.0 - 1.0) * tangent;
  vec3 ray = normalize(forward + right * p.x + up * p.y), light = vec3(0.0), through = vec3(1.0);
  float hit = 1e9;
  float moonT = -1.0; vec3 rayM = toM * ray; vec3 stand = eyeM + normalize(eyeM) * groundLift; if (moonOn) moonT = moonHit(stand, rayM);
  // Earth's coordinates are stretched so the ellipsoid is a sphere; stretch converts lengths back.
  vec3 dE = toE * ray; float stretch = length(dE); dE /= stretch;
  vec2 ground = sphere(eyeE, dE, 1.0), air = sphere(eyeE, dE, 1.0 + TOP_KM * KM * airScale), deck = sphere(eyeE, dE, 1.0 + 8.0 * KM * airScale);
  bool land = ground.x < ground.y && ground.x > 0.0; float moonE = moonT > 0.0 ? moonT * stretch : 1e9;
  bool moonFirst = moonE < (land ? ground.x : max(air.x, 0.0));
  if (!moonFirst && air.x < air.y && air.y > 0.0) {
    float start = max(air.x, 0.0), stop = land ? ground.x : air.y;
    march(eyeE, dE, start, stop, land, light, through);
    light += glowSkin(eyeE, dE, stop);
    if (deck.x < deck.y && deck.x > 0.0) {
      vec3 n = normalize(eyeE + dE * deck.x); float facing = max(dot(n, -dE), 0.0), footprint = deck.x * pixelAngle / sqrt(max(facing, 0.03));
      // Beyond the horizon the deck is crossed twice, edge on: only its near side counts.
      vec4 c = clouds(n, dE, footprint); float a = c.a * (land ? 1.0 : smoothstep(0.0, 0.035, facing) * 0.9);
      light += through * c.rgb * a; through *= 1.0 - a;
      if (!land && a > 0.5) hit = deck.x / stretch;
    }
    if (land) {
      vec3 n = normalize(eyeE + dE * ground.x); float water, footprint = ground.x * pixelAngle / sqrt(max(dot(n, -dE), 0.03));
      light += through * surface(n, dE, footprint, water); through = vec3(0.0); hit = ground.x / stretch;
    }
  }
  if (moonT > 0.0 && !(land && !moonFirst)) { light += through * moonColour(stand + rayM * moonT, rayM, moonT); through = vec3(0.0); hit = moonT; }
  if (through.r + through.g + through.b > 0.0) {
    float off = length(cross(ray, sunDir)); if (dot(ray, sunDir) < 0.0) off = 2.0;
    // Air bends light: a ray grazing the ground turns by a little over a degree, less higher up. Where
    // that bend reaches the hidden Sun, its reddened image is spread thin along the limb.
    float graze = (length(eyeE - dE * dot(eyeE, dE)) - 1.0) / (KM * airScale);
    if (!land && ring > 0.0 && graze > 0.0 && graze < 60.0 && dot(eyeE, dE) < 0.0) { float bend = 0.0218 * exp(-graze / 7.6), miss_ = (off - bend) / (sunAngular * 2.2); light += pow(through, vec3(0.42, 0.55, 0.80)) * ring * exp(-miss_ * miss_) * vec3(1.0, 0.62, 0.40); }
    float edge = 1.0 - smoothstep(sunAngular - pixelAngle, sunAngular + pixelAngle, off), across = min(1.0, off / sunAngular);
    light += pow(through, vec3(0.75, 0.62, 0.55)) * vec3(1.0, 0.90, 0.74) * edge * (0.45 + 0.55 * sqrt(max(0.0, 1.0 - across * across))) * sunGain;
    // The corona, streaming a few radii out: only an eclipse is dark enough to show it.
    float rs = off / sunAngular; if (rs > 0.95 && rs < 14.0) { vec3 q = normalize(cross(ray, sunDir)); float rays_ = 0.75 + 0.7 * pow(noise(q * 3.0 + 3.0), 2.0) + 0.12 * noise(q * 11.0); light += through * vec3(0.95, 0.97, 1.0) * sunGain * 1.6e-5 * rays_ * (pow(rs, -4.5) * 6.0 + pow(rs, -2.6)) * pow(1.0 - rs / 14.0, 2.0); }
    // The zodiacal light: dust along the planets' plane, brightest near the Sun.
    if (zodiac > 0.0) { const vec3 ECL = vec3(0.0, 0.917482, 0.397777); float away = acos(clamp(dot(ray, sunDir), -1.0, 1.0)), beta = asin(clamp(dot(ray, ECL), -1.0, 1.0)), e = sqrt(away * away + beta * beta * 9.0) + 0.06; light += through * vec3(1.0, 0.90, 0.78) * zodiac * 0.055 * pow(e, -1.35); }
    if (milky > 0.0) light += through * galaxy(ray) * milky;
  }
  gl_FragColor = vec4(min(light, vec3(30000.0)), dot(through, vec3(0.3333)));
  float z = hit * dot(ray, forward); gl_FragDepth = hit > 1e8 ? 1.0 : clamp(((farZ + nearZ) - 2.0 * farZ * nearZ / z) / (farZ - nearZ) * 0.5 + 0.5, 0.0, 1.0);
}`;
