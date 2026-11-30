import { getKubernetesClient } from '../lib/get-kubernetes-client.js'
import k8s from '@kubernetes/client-node'
import { servicesNamespace } from '../lib/config.js'
import {
  IMAGE_PULL_SECRET_NAME,
  RESTART_ANNOTATION_KEY,
} from '../lib/constants.js'
import { isDeploymentOwner, loadDeployment } from '../lib/resolve-deployment.js'
import { getDeploymentName, handleErrorResponse } from '../lib/util.js'

export async function restartDeployment(ctx) {
  const { req, res, user } = ctx
  const deployment = await loadDeployment(ctx)
  if (!deployment) {
    return { message: 'api_errors.not_found' }
  }
  if (!isDeploymentOwner(req, user, deployment)) {
    res.status(403)
    return { message: 'api_errors.forbidden' }
  }
  try {
    const statefulSetName = getDeploymentName(deployment.id)
    const client = getKubernetesClient(servicesNamespace, k8s.AppsV1Api)
    const { body: existing } = await client.listNamespacedStatefulSet(
      servicesNamespace,
      undefined,
      undefined,
      undefined,
      `metadata.name=${statefulSetName}`
    )
    if (existing.items.length === 1) {
      const patch = [
        {
          op: 'replace',
          path: '/spec/template/metadata/annotations',
          value: {
            [RESTART_ANNOTATION_KEY]: new Date().toISOString(),
          },
        },
        // Restarting recreates every pod from the STORED template, which
        // for deployments created before imagePullSecrets were introduced
        // lacks the registry credential: with imagePullPolicy Always
        // (see make-container.js) the kubelet would fail the pull once
        // registry.kitegg.de is private. A restart is already a
        // client-requested pod recreation, so folding the secret in here
        // converges the template without restarting anything prematurely.
        // (Pod recreation outside this endpoint — node drains, evictions,
        // pod deletion — is covered by the imagePullSecrets on the
        // namespace's ServiceAccount, see k8s/serviceaccount-image-pull.yaml.)
        {
          // JSON patch 'add' on an existing object member replaces it, so
          // this works whether or not the template already carries pull
          // secrets
          op: 'add',
          path: '/spec/template/spec/imagePullSecrets',
          value: [{ name: IMAGE_PULL_SECRET_NAME }],
        },
      ]
      const options = {
        headers: {
          'Content-type': k8s.PatchUtils.PATCH_FORMAT_JSON_PATCH,
        },
      }
      await client.patchNamespacedStatefulSet(
        statefulSetName,
        servicesNamespace,
        patch,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        options
      )
      return { success: true }
    }
    res.status(404)
    return { message: 'api_errors.not_found' }
  } catch (err) {
    return handleErrorResponse(res, err)
  }
}
