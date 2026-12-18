/**
 * The hoisted `execute` shared by every WebGPU globe tile command, colour and
 * pick alike. The body reads only `this.*` fields and closes over nothing, so a
 * single module-level function stands in for a per-tile-per-pass
 * `execute: function(renderPass){…}` literal, which would allocate one closure
 * per command per frame — on the order of 39,000 per frame on a moving-camera
 * globe view. Call sites invoke it method-style
 * (`command.execute(renderPass)`), so `this` still binds to the command.
 *
 * When the command loop passes a render-state filter, the pipeline, bind
 * groups and buffers go through it, so state that the previous tile already
 * bound on this encoder is not bound again; the draw always goes to the
 * encoder.
 *
 * @param {GPURenderPassEncoder} renderPass The pass to draw into.
 * @param {object} [context] Unused; the command loop passes its context here.
 * @param {object} [stateFilter] The loop's render-state filter, if any.
 *
 * @private
 */
function executeWebGPUGlobeTileCommand(renderPass, context, stateFilter) {
  const pass = stateFilter ? stateFilter.bind(renderPass) : renderPass;
  pass.setPipeline(this._pipeline);
  for (let i = 0; i < this._bindGroups.length; i++) {
    // Group 0 carries dynamic offsets (camera + tile + eclipse UB slices in
    // their ring pages); pass them so the bind group resolves to this
    // command's actual UB regions.
    if (i === 0 && this._bindGroup0DynamicOffsets !== undefined) {
      pass.setBindGroup(0, this._bindGroups[0], this._bindGroup0DynamicOffsets);
    } else {
      pass.setBindGroup(i, this._bindGroups[i]);
    }
  }
  pass.setVertexBuffer(0, this._vertexBuffer);
  pass.setIndexBuffer(this._indexBuffer, this._indexFormat);
  renderPass.drawIndexed(this._indexCount);
}

export default executeWebGPUGlobeTileCommand;
