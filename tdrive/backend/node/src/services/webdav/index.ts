import { FastifyInstance, FastifyRequest } from "fastify";
import WebServerAPI from "../../core/platform/services/webserver/provider";
import { Prefix, TdriveService } from "../../core/platform/framework";
import { WEBDAV_PORT, WEBDAV_TOKEN_PREFIX, webdavTokens } from "./server";

/**
 * API utilisée par l'écran "Lecteur réseau" de rDrive : afficher ou régénérer
 * l'adresse personnelle du lecteur WebDAV de l'utilisateur connecté.
 */
@Prefix("/internal/services/webdav/v1")
export default class WebDAVService extends TdriveService<undefined> {
  version = "1";
  name = "webdav";

  public doInit: () => Promise<this> = async () => {
    const fastify = this.context.getProvider<WebServerAPI>("webserver").getServer();
    fastify.register(
      (instance: FastifyInstance, _opts, next) => {
        instance.route({
          method: "GET",
          url: "/address",
          preValidation: [instance.authenticate],
          handler: async (request: FastifyRequest) => this.address(request.currentUser.id),
        });
        instance.route({
          method: "POST",
          url: "/address/regenerate",
          preValidation: [instance.authenticate],
          handler: async (request: FastifyRequest) => {
            webdavTokens.rotate(request.currentUser.id);
            return this.address(request.currentUser.id);
          },
        });
        next();
      },
      { prefix: this.prefix },
    );
    return this;
  };

  private address(userId: string) {
    const hostOf = (value?: string) => {
      if (!value) return null;
      try {
        return new URL(value.includes("://") ? value : `http://${value}`).hostname;
      } catch {
        return null;
      }
    };
    return {
      enabled: process.env.WEBDAV_ENABLED !== "false",
      port: WEBDAV_PORT,
      // chemin à ajouter après http://<hôte>:<port>
      path: `/${WEBDAV_TOKEN_PREFIX}/${webdavTokens.get(userId)}/`,
      // hôtes connus de la box : réseau local et VPN
      local_host: hostOf(process.env.REACT_APP_FRONTEND_URL_PRIVATE),
      vpn_host: hostOf(process.env.REACT_APP_FRONTEND_URL),
    };
  }

  api(): undefined {
    return undefined;
  }
}
