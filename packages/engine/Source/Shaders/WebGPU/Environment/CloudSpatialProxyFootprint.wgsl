//>>ifdef CLOUD_SPATIAL_PROXY
fn cloudSpatialProxyCellAtLatitude(latitudeCosine: f32) -> vec2<f32> {
  let top = max(max(max(cloud.cloudLayerTop, cloud.deckBoundsLow.y),
    max(cloud.deckBoundsMid.y, cloud.deckBoundsHigh.y)), 0.0);
  return cloudSpatialProxyCellSize(vec2<f32>(cloudSpatialProxyDimensions(0)),
    vec2<f32>(cloud.planetRadius, cloud.planetPolarRadius) + vec2<f32>(top), latitudeCosine);
}
//>>else
//>>endif
