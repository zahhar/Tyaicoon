import {Quaternion, Vector3} from 'three';

// Keep simulation, lights and public transport on their existing tick. Inside
// a rendered frame, sample the last two close-up poses one road tick behind.
// Never predict beyond an observed pose or bridge a seek or a missed tick.
export const ROAD_TICK_MS = 40;
export class CarMotion {
  from = new Vector3();
  to = new Vector3();
  startRotation = new Quaternion();
  endRotation = new Quaternion();

  push(transform, now, seconds, continuous) {
    const dt = now - this.time;
    const step = seconds - this.seconds;
    this.from.copy(this.to);
    this.startRotation.copy(this.endRotation);
    this.to.copy(transform.position);
    this.endRotation.copy(transform.quaternion);
    this.time = now;
    this.seconds = seconds;
    this.interval = dt;
    const moved = this.from.distanceToSquared(this.to);
    return continuous && dt > 0 && dt < 100 && step > 0 && step < .12 &&
      moved < 16 && (moved > 1e-10 || this.startRotation.angleTo(this.endRotation) > 1e-5);
  }

  sample(now, transform) {
    const t = Math.max(0, Math.min(1, 1 + (now - this.time - ROAD_TICK_MS) / this.interval));
    transform.position.lerpVectors(this.from, this.to, t);
    transform.quaternion.slerpQuaternions(this.startRotation, this.endRotation, t);
    transform.updateMatrix();
  }
}

// Project the four corners of the padded camera frustum onto the ground.
// If the view includes the ground under the eye, keep the full circle.
// The wedge never depends on terrain height and includes bridges and hills.
export function trafficWedge(camera, margin) {
  if (!camera.isPerspectiveCamera) return null;
  const m = camera.matrixWorld.elements, eye = camera.position;
  const dx = -m[8], dz = -m[10], x0 = eye.x, z0 = eye.z;
  const ray = new Vector3();
  let low = Infinity, high = -Infinity;
  for (const x of [-margin, margin]) for (const y of [-margin, margin]) {
    ray.set(x, y, 0).unproject(camera).sub(eye);
    const forward = ray.x * dx + ray.z * dz;
    if (!(forward > 1e-6)) return null;
    const slope = (ray.x * dz - ray.z * dx) / forward;
    low = Math.min(low, slope);
    high = Math.max(high, slope);
  }
  return (x, z) => {
    const forward = (x - x0) * dx + (z - z0) * dz;
    const side = (x - x0) * dz - (z - z0) * dx;
    return side >= low * forward - 1e-4 && side <= high * forward + 1e-4;
  };
}

// Clear any range left by a skipped draw before publishing the populated prefix.
export function uploadInstances(attribute, count) {
  if (!count) return;
  attribute.clearUpdateRanges();
  attribute.addUpdateRange(0, count * attribute.itemSize);
  attribute.needsUpdate = true;
}
