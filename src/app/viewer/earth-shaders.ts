// The globe and cloud shells sample plain north-up equirectangular maps. Both derive the
// texture coordinate from the model-space surface normal rather than the mesh UV, so the
// mapping is explicit: the model frame is the render frame, where +Y is the Earth's pole
// and the ECEF axes are (x, y, z) = (X, -Z, Y). That makes east and north known exactly,
// which is what the tangent-space normal map needs.
/**
 * `dithered(colour)`: under half a display step of fixed noise, so slow gradients do not show as
 * bands in 8 bits. Black stays black.
 */
export const ditherShader = `
vec3 dithered(vec3 color) {
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
    return color + noise * min(1.0, max(color.r, max(color.g, color.b)) * 255.0) / 255.0;
}
`;

const glslConstants = `
#define PI 3.141592653589793
`;

const equirectangularUv = `
vec2 surfaceUv(vec3 modelNormal) {
    float latitude = asin(clamp(modelNormal.y, -1.0, 1.0));
    float longitude = atan(-modelNormal.z, modelNormal.x);
    return vec2(0.5 + longitude / (2.0 * PI), 0.5 + latitude / PI);
}
// u jumps from 1 back to 0 at the antimeridian. Plain sampling sees that jump as a huge
// screen-space derivative, drops to the smallest mip there and draws a seam down the Pacific
// in the whole-Earth average colour. Measuring the u change the short way round the wrap
// keeps the mip level continuous; the maps repeat horizontally so filtering wraps too.
vec4 surfaceTexture(sampler2D map, vec2 uv) {
    vec2 dx = dFdx(uv);
    vec2 dy = dFdy(uv);
    dx.x -= floor(dx.x + 0.5);
    dy.x -= floor(dy.x + 0.5);
    return textureGrad(map, uv, dx, dy);
}
vec3 surfaceEast(vec3 modelNormal) {
    vec3 east = cross(vec3(0.0, 1.0, 0.0), modelNormal);
    float length2 = dot(east, east);
    return length2 < 1.0e-8 ? vec3(1.0, 0.0, 0.0) : east * inversesqrt(length2);
}
`;

/** The equirectangular surface lookup (surfaceUv, surfaceTexture), for other globe materials. */
export const surfaceShader = `${glslConstants}${equirectangularUv}`;

// The sun direction arrives as a subsolar longitude/latitude in degrees; rotate it into the
// model frame by the Earth rotation the scene is drawn with.
const sunDirection = `
vec3 sunModelDirection(vec2 sunPosition, float earthRotation) {
    float sunLon = sunPosition.x * PI / 180.0;
    float sunLat = sunPosition.y * PI / 180.0;
    vec3 sunECEF = vec3(cos(sunLat) * cos(sunLon), cos(sunLat) * sin(sunLon), sin(sunLat));
    float c = cos(-earthRotation);
    float s = sin(-earthRotation);
    vec3 sunModel = vec3(sunECEF.x * c - sunECEF.y * s, sunECEF.x * s + sunECEF.y * c, sunECEF.z);
    return normalize(vec3(sunModel.x, sunModel.z, -sunModel.y));
}
`;

const surfaceVertexShader = `varying vec3 vModelNormal; void main() { vModelNormal = normalize(normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

// The lit globe also needs the direction to the eye, for the Sun's glint and the aerial haze.
const litSurfaceVertexShader = `
varying vec3 vModelNormal;
varying vec3 vModelView;
void main() {
    vModelNormal = normalize(normal);
    // World to model axes: the model matrix is a pure rotation, so its transpose undoes it.
    vModelView = transpose(mat3(modelMatrix)) * (cameraPosition - (modelMatrix * vec4(position, 1.0)).xyz);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

export const dayNightShader = {
  vertexShader: litSurfaceVertexShader,
  fragmentShader: `
uniform sampler2D dayTexture, nightTexture, normalMap;
uniform vec2 sunPosition;
uniform float earthRotation;
uniform float normalStrength;
// City lights, 1 from orbit; dimmed near the ground, where one texel of the night map would
// otherwise light the whole landscape.
uniform float nightLights;
// 1 while GlowPass draws what glows: city lights alone, in linear light.
uniform float glowOnly;
varying vec3 vModelNormal;
varying vec3 vModelView;
${glslConstants}
${equirectangularUv}
${ditherShader}
${sunDirection}
void main() {
    vec3 geometricNormal = normalize(vModelNormal);
    vec2 uv = surfaceUv(geometricNormal);
    vec3 sunDir = sunModelDirection(sunPosition, earthRotation);
    // Tangent-space normal map. Measured against known slopes in this map (Andes west
    // flank, Himalaya south flank, flat ocean as the baseline): +x is east and +y is
    // SOUTH, so the green channel is inverted from the OpenGL convention.
    vec3 east = surfaceEast(geometricNormal);
    vec3 north = cross(geometricNormal, east);
    vec3 tangentNormal = surfaceTexture(normalMap, uv).xyz * 2.0 - 1.0;
    vec3 shadingNormal = normalize(geometricNormal + normalStrength * (tangentNormal.x * east - tangentNormal.y * north));
    float intensity = dot(geometricNormal, sunDir);
    // Relief only shades the lit side, and fades out near the terminator so the night map
    // and the sunset band stay clean.
    float relief = mix(1.0, clamp(dot(shadingNormal, sunDir) / max(intensity, 0.05), 0.55, 1.45), smoothstep(0.05, 0.35, intensity));
    // The day and night maps are sRGB textures, so these samples arrive decoded to linear
    // light and are blended there.
    vec3 dayMap = surfaceTexture(dayTexture, uv).rgb;
    // The basemap paints open water one flat blue; its red channel is near zero there and
    // nowhere on land, so blue over red picks the water out without another map to download.
    float water = smoothstep(0.10, 0.24, dayMap.b - dayMap.r * 1.5);
    vec3 viewDir = normalize(vModelView);
    float facing = max(dot(geometricNormal, viewDir), 0.0);
    // The aerial effects belong to views from space; near the ground AtmospherePass has the air.
    float fromSpace = smoothstep(0.004, 0.06, length(cameraPosition) - 1.0);

    vec3 ocean = dayMap * vec3(0.60, 0.56, 0.70);
    vec3 albedo = mix(dayMap * 1.05, ocean, water * mix(0.35, 1.0, fromSpace));
    // A soft falloff towards the terminator gives the ball its roundness; it is gentler than a
    // true cosine so that coastlines stay legible at low Sun.
    float sunlight = mix(0.42, 1.25, smoothstep(0.0, 0.85, intensity));
    vec3 day = albedo * relief * sunlight;

    // Sun glint on water: a tight core inside a broad, wind-roughened sheen.
    vec3 halfway = normalize(sunDir + viewDir);
    float specular = max(dot(geometricNormal, halfway), 0.0);
    float glint = pow(specular, 90.0) * 0.20 + pow(specular, 14.0) * 0.11;
    day += vec3(1.0, 0.90, 0.72) * glint * water * smoothstep(0.0, 0.25, intensity) * fromSpace;

    // Air seen edge-on scatters blue over the surface, so the disc brightens into its limb.
    float grazing = pow(1.0 - facing, 3.2);
    day = mix(day, vec3(0.20, 0.45, 0.86), grazing * 0.62 * fromSpace * smoothstep(-0.05, 0.35, intensity));

    vec3 night = surfaceTexture(nightTexture, uv).rgb * vec3(1.0, 0.86, 0.66) * 0.95 * nightLights;
    vec3 base = mix(night, day, smoothstep(-0.12, 0.18, intensity));
    // A ShaderMaterial is not encoded to the output colour space for free: without this the
    // linear values would be written straight to the sRGB canvas.
    gl_FragColor = vec4(base, 1.0);
    #include <colorspace_fragment>
    // The terminator and night tints were tuned as display colours, so they are added after
    // encoding. The warm band is narrow: twilight is a few degrees wide.
    float terminatorFactor = exp(-70.0 * (intensity - 0.03) * (intensity - 0.03));
    vec3 sunsetTint = vec3(1.0, 0.42, 0.14) * terminatorFactor * 0.13;
    float nightAmbient = smoothstep(0.1, -0.3, intensity);
    vec3 ambientTint = vec3(0.012, 0.022, 0.055) * nightAmbient;
    gl_FragColor.rgb = dithered(gl_FragColor.rgb + sunsetTint + ambientTint);
    if (glowOnly > 0.5) gl_FragColor = vec4(max(night - 0.06, 0.0) * (1.0 - smoothstep(-0.12, 0.18, intensity)), 1.0);
}`,
};

// The air around the limb. The shell is only a canvas: each pixel finds how high its line of
// sight passes over the surface and glows with the density there, so the light falls off
// smoothly into space whatever the shell's radius. Lines that meet the ground are hidden by
// the globe's depth. Works in a frame scaled so the ellipsoid is the unit sphere.
export const atmosphereShader = {
  vertexShader: `
uniform float polarScale;
varying vec3 vUnitPosition;
varying vec3 vUnitCamera;
void main() {
    vec3 toUnit = vec3(1.0, 1.0 / polarScale, 1.0);
    vUnitPosition = position * toUnit;
    vUnitCamera = (transpose(mat3(modelMatrix)) * cameraPosition) * toUnit;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`,
  fragmentShader: `
uniform vec2 sunPosition;
uniform float earthRotation;
uniform float shellRadius;
// How much of the Sun the Earth hides from the camera, 0 to 1.
uniform float eclipse;
varying vec3 vUnitPosition;
varying vec3 vUnitCamera;
${glslConstants}
${ditherShader}
${sunDirection}
void main() {
    vec3 ray = normalize(vUnitPosition - vUnitCamera);
    // Closest approach to the Earth's centre, or the camera itself when looking outward.
    vec3 nearest = vUnitCamera + ray * max(-dot(vUnitCamera, ray), 0.0);
    float radius = length(nearest);
    // The globe hides these by depth, but from the Moon the depth buffer cannot tell the two apart.
    if (radius < 0.9995 && dot(vUnitCamera, ray) < 0.0) discard;
    float height = max(radius - 1.0, 0.0);
    // Two layers: a bright, thin skin and a faint, deep blue above it (scale heights are
    // exaggerated about fourfold so the limb reads at whole-Earth zoom).
    float skin = exp(-height / 0.0045);
    float veil = exp(-height / 0.0140);
    veil *= 1.0 - smoothstep(0.6, 1.0, height / (shellRadius - 1.0));

    vec3 sunDir = sunModelDirection(sunPosition, earthRotation);
    float sunHeight = dot(nearest / radius, sunDir);
    float daylight = smoothstep(-0.18, 0.30, sunHeight);
    float twilight = exp(-28.0 * (sunHeight + 0.02) * (sunHeight + 0.02));
    // Looking towards the Sun through the air, forward scattering lights the whole arc.
    float forward = pow(max(dot(ray, sunDir), 0.0), 6.0);

    vec3 color = (vec3(0.50, 0.78, 1.0) * skin * 0.75 + vec3(0.12, 0.38, 0.95) * veil * 0.60) * daylight;
    color += (vec3(1.0, 0.50, 0.18) * skin + vec3(0.55, 0.16, 0.20) * veil * 0.35) * twilight * (0.40 + 1.2 * forward);
    // Airglow: the night limb never goes quite black.
    color += vec3(0.05, 0.11, 0.16) * skin * (1.0 - daylight) * 0.8;
    // The air bends light: a ray grazing the ground turns by a little over a degree, less higher up.
    // Where that bend reaches the hidden Sun its reddened image is spread thin along the limb: every
    // sunrise and sunset at once, a ring of fire from the Moon.
    if (eclipse > 0.0) {
        float bend = 0.0218 * exp(-height / 0.0045);
        float missed = (acos(clamp(dot(ray, sunDir), -1.0, 1.0)) - bend) / 0.0105;
        color += vec3(1.0, 0.46, 0.17) * (0.35 + 0.65 * skin) * exp(-missed * missed) * 1.7 * eclipse;
    }
    float fromSpace = smoothstep(0.006, 0.05, length(vUnitCamera) - 1.0);
    gl_FragColor = vec4(dithered(color * fromSpace), 1.0);
}`,
};

export const cloudShader = {
  vertexShader: surfaceVertexShader,
  fragmentShader: `
uniform sampler2D cloudTexture;
uniform vec2 sunPosition;
uniform float earthRotation;
varying vec3 vModelNormal;
${glslConstants}
${equirectangularUv}
${sunDirection}
void main() {
    vec3 modelNormal = normalize(vModelNormal);
    vec3 sunDir = sunModelDirection(sunPosition, earthRotation);
    float sunDot = dot(modelNormal, sunDir);
    // The cloud map is white cloud on black, so its luminance is the coverage.
    vec3 cloudTex = surfaceTexture(cloudTexture, surfaceUv(modelNormal)).rgb;
    float coverage = dot(cloudTex, vec3(0.2126, 0.7152, 0.0722));
    // Light enough that the cloudless day map reads through the layer.
    float alpha = smoothstep(0.05, 0.75, coverage) * 0.38;
    vec3 dayCloud = vec3(0.92);
    vec3 nightCloud = vec3(0.035);
    vec3 cloudColor = mix(nightCloud, dayCloud, smoothstep(-0.1, 0.2, sunDot));
    gl_FragColor = vec4(cloudColor, alpha);
}`,
};
