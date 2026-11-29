// The globe and cloud shells sample plain north-up equirectangular maps. Both derive the
// texture coordinate from the model-space surface normal rather than the mesh UV, so the
// mapping is explicit: the model frame is the render frame, where +Y is the Earth's pole
// and the ECEF axes are (x, y, z) = (X, -Z, Y). That makes east and north known exactly,
// which is what the tangent-space normal map needs.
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

export const dayNightShader = {
  vertexShader: surfaceVertexShader,
  fragmentShader: `
uniform sampler2D dayTexture, nightTexture, normalMap;
uniform vec2 sunPosition;
uniform float earthRotation;
uniform float normalStrength;
// City lights, 1 from orbit; dimmed near the ground, where one texel of the night map would
// otherwise light the whole landscape.
uniform float nightLights;
varying vec3 vModelNormal;
${glslConstants}
${equirectangularUv}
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
    // light and are blended there. The Natural Earth III basemap is already the colour it
    // should render as (its deep ocean is (0, 95, 153)), so only a slight lift is applied.
    vec4 day = surfaceTexture(dayTexture, uv) * 1.05 * relief;
    vec4 night = surfaceTexture(nightTexture, uv) * 0.72 * nightLights;
    vec4 base = mix(night, day, smoothstep(-0.15, 0.2, intensity));
    // A ShaderMaterial is not encoded to the output colour space for free: without this the
    // linear values were written straight to the sRGB canvas, and the ocean rendered as
    // (0, 31, 85) instead of the basemap's (0, 95, 153).
    gl_FragColor = vec4(base.rgb, 1.0);
    #include <colorspace_fragment>
    // The terminator and night tints were tuned as display colours, so they are added after
    // encoding.
    float terminatorFactor = exp(-12.0 * intensity * intensity) * smoothstep(-0.4, 0.05, intensity);
    vec3 sunsetTint = vec3(1.0, 0.45, 0.15) * terminatorFactor * 0.35;
    float nightAmbient = smoothstep(0.1, -0.4, intensity);
    vec3 ambientTint = vec3(0.02, 0.03, 0.08) * nightAmbient;
    gl_FragColor.rgb += sunsetTint + ambientTint;
}`,
};

export const atmosphereShader = {
  vertexShader: `
varying vec3 vNormal;
varying vec3 vViewPosition;
varying vec3 vModelNormal;
void main() {
    vModelNormal = normalize(normal);
    vNormal = normalize(normalMatrix * normal);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPosition = -mvPosition.xyz;
    gl_Position = projectionMatrix * mvPosition;
}`,
  fragmentShader: `
uniform vec3 atmosphereColor;
uniform vec2 sunPosition;
uniform float earthRotation;
uniform float atmospherePower;
uniform float atmosphereCoefficient;
varying vec3 vNormal;
varying vec3 vViewPosition;
varying vec3 vModelNormal;
${glslConstants}
${sunDirection}
void main() {
    vec3 viewVector = normalize(vViewPosition);
    float viewDot = max(0.0, dot(vNormal, viewVector));
    float rimSharp = pow(atmosphereCoefficient - viewDot, atmospherePower + 2.0);
    float rimSoft = pow(atmosphereCoefficient - viewDot, atmospherePower * 0.6);
    float intensity = rimSharp * 0.7 + rimSoft * 0.3;
    vec3 sunDir = sunModelDirection(sunPosition, earthRotation);
    float sunDot = dot(vModelNormal, sunDir);
    float dayFactor = smoothstep(-0.3, 0.5, sunDot);
    vec3 dayAtmo = atmosphereColor * 1.2;
    float terminatorFactor = exp(-8.0 * sunDot * sunDot);
    vec3 sunsetColor = vec3(1.0, 0.4, 0.1);
    float nightFactor = smoothstep(0.2, -0.5, sunDot);
    vec3 nightAtmo = vec3(0.05, 0.08, 0.2);
    vec3 atmoColor = dayAtmo * dayFactor + sunsetColor * terminatorFactor * 1.15 + nightAtmo * nightFactor;
    float alpha = intensity * max(dayFactor * 0.8, max(terminatorFactor * 0.9, nightFactor * 0.15));
    gl_FragColor = vec4(atmoColor, alpha);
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
