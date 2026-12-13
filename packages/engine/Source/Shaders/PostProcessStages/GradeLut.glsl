// Perceptual Oklab 32^3 grading LUT packed as 1024x32 2D strip (WebGL2 twin)
uniform sampler2D colorTexture;
uniform sampler2D u_gradeLutTex;
uniform float u_intensity;
uniform float u_hdrScale;
in vec2 v_textureCoordinates;

vec3 sampleLutSlice(int ix, int iy, int iz) {
    float x = (float(iz * 32 + ix) + 0.5) / 1024.0;
    float y = (float(iy) + 0.5) / 32.0;
    return texture(u_gradeLutTex, vec2(x, y)).rgb;
}

void main() {
    vec3 color = texture(colorTexture, v_textureCoordinates).rgb;
    if (u_intensity <= 1.0e-5) {
        out_FragColor = vec4(color, 1.0);
        return;
    }
    vec3 u = clamp(sqrt(max(color / max(u_hdrScale, 1.0), vec3(0.0))), vec3(0.0), vec3(1.0)) * 31.0;
    ivec3 i0 = min(ivec3(floor(u)), ivec3(30));
    vec3 f = u - vec3(i0);
    vec3 c000 = sampleLutSlice(i0.x, i0.y, i0.z);
    vec3 c100 = sampleLutSlice(i0.x + 1, i0.y, i0.z);
    vec3 c010 = sampleLutSlice(i0.x, i0.y + 1, i0.z);
    vec3 c110 = sampleLutSlice(i0.x + 1, i0.y + 1, i0.z);
    vec3 c001 = sampleLutSlice(i0.x, i0.y, i0.z + 1);
    vec3 c101 = sampleLutSlice(i0.x + 1, i0.y, i0.z + 1);
    vec3 c011 = sampleLutSlice(i0.x, i0.y + 1, i0.z + 1);
    vec3 c111 = sampleLutSlice(i0.x + 1, i0.y + 1, i0.z + 1);
    vec3 c00 = mix(c000, c100, f.x);
    vec3 c10 = mix(c010, c110, f.x);
    vec3 c01 = mix(c001, c101, f.x);
    vec3 c11 = mix(c011, c111, f.x);
    vec3 graded = mix(mix(c00, c10, f.y), mix(c01, c11, f.y), f.z);
    out_FragColor = vec4(mix(color, graded, clamp(u_intensity, 0.0, 1.0)), 1.0);
}
