#ifdef CLOUD_WEATHER_MATERIAL
uniform sampler2D u_weatherMaterial;
uniform sampler2D u_fallbackMaterial;
uniform vec2 u_materialSize;
uniform vec2 u_materialPlanes;
uniform vec2 u_fallbackMaterialSize;
uniform vec4 u_weatherMaterialConfig;

mat2x3 cloudMaterialTap(sampler2D source, vec2 size, float planes, vec2 cell)
{
    vec2 index = vec2(mod(cell.x, size.x), clamp(cell.y, 0.0, size.y - 1.0));
    vec2 uv = vec2((index.x + 0.5) / size.x, (index.y + 0.5) / (size.y * planes));
    vec4 a = floor(texture(source, uv) * 255.0 + 0.5);
    vec4 b = floor(texture(source, uv + vec2(0.0, 1.0 / planes)) * 255.0 + 0.5);
    vec4 c = floor(texture(source, uv + vec2(0.0, 2.0 / planes)) * 255.0 + 0.5);
    float support = a.r / 255.0;
    float density = dot(a.gb, vec2(1.0, 256.0)) / 65535.0;
    float extinction = dot(vec2(a.a, b.r), vec2(1.0, 256.0)) / 65535.0;
    float phase = dot(vec2(b.a, c.r), vec2(1.0, 256.0)) / 65535.0;
    float optical = support * density * extinction;
    vec3 measured = vec3(0.0);
    if (planes > 3.5) {
        vec4 d = floor(texture(source, uv + vec2(0.0, 3.0 / planes)) * 255.0 + 0.5);
        float known = dot(d.ba, vec2(1.0, 256.0)) / 65535.0 * support;
        float coefficient = (exp2(dot(d.rg, vec2(1.0, 256.0)) / 1024.0) - 1.0) / 1048576.0;
        measured = vec3(known, known * coefficient, known * coefficient * phase);
    }
    return mat2x3(vec3(support, optical, optical * phase), measured);
}

mat2x3 cloudMaterialMix(mat2x3 a, mat2x3 b, float weight)
{
    return a * (1.0 - weight) + b * weight;
}

mat2x3 cloudMaterialMoments(sampler2D source, vec2 size, float planes, vec2 uv)
{
    vec2 position = vec2(fract(uv.x), clamp(uv.y, 0.0, 1.0)) * size - 0.5;
    vec2 low = floor(position);
    vec2 fraction = fract(position);
    return cloudMaterialMix(cloudMaterialMix(cloudMaterialTap(source, size, planes, low),
        cloudMaterialTap(source, size, planes, low + vec2(1.0, 0.0)), fraction.x),
        cloudMaterialMix(cloudMaterialTap(source, size, planes, low + vec2(0.0, 1.0)),
        cloudMaterialTap(source, size, planes, low + vec2(1.0, 1.0)), fraction.x), fraction.y);
}

vec4 cloudShellWeatherMaterial(vec2 uv)
{
    mat2x3 field = cloudMaterialMoments(u_weatherMaterial, u_materialSize, u_materialPlanes.x, uv);
    if (u_supportEnabled > 0.5) {
        float support = clamp(sampleCloudWeather(u_support, uv).r, 0.0, 1.0);
        field *= min(1.0, support / max(field[0].x, 0.000001));
        if (support < 1.0) {
            field += cloudMaterialMoments(u_fallbackMaterial, u_fallbackMaterialSize, u_materialPlanes.y, uv) * (1.0 - support);
        }
    }
    vec3 moments = field[0], measured = field[1];
    float strength = clamp(u_weatherMaterialConfig.z, 0.0, 1.0);
    float ordinary = (1.0 - clamp(moments.x * strength, 0.0, 1.0)) * u_weatherMaterialConfig.x * 0.42;
    float optical = ordinary + moments.y * strength;
    float phase = (ordinary * u_weatherMaterialConfig.y +
        (moments.z + moments.y * u_weatherMaterialConfig.w) * strength) / max(optical, 0.000000001);
    float known = clamp(measured.x * strength, 0.0, 1.0);
    if (measured.y > 0.0) {
        phase = mix(phase, measured.z / measured.y + u_weatherMaterialConfig.w, known);
    }
    return vec4(optical / 0.42, clamp(phase, -0.95, 0.95), known, measured.y / max(measured.x, 0.000000001));
}

float cloudShellPhase(float cosine, float g)
{
    float square = g * g;
    return (1.0 - square) / pow(max(1.0 + square - 2.0 * g * cosine, 0.0001), 1.5);
}
#endif
