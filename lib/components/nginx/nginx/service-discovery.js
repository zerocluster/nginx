import Ajv from "#core/ajv";
import { readConfig } from "#core/config";
import Events from "#core/events";
import { sanitizeFilename } from "#core/fs";

const METADATA_NAME = "proxy",
    VALIDATE_PROXY = new Ajv().compile(
        await readConfig( "../resources/schemas/proxy.schema.yaml", {
            "resolve": import.meta.url,
        } )
    );

export default class NginxServiceDiscovery {
    #nginx;
    #events;
    #proxies = {};

    constructor ( nginx ) {
        this.#nginx = nginx;
    }

    // properties
    get app () {
        return this.#nginx.app;
    }

    get nginx () {
        return this.#nginx;
    }

    // public
    async start () {
        this.#events = new Events().link( this.app.cluster.serviceDiscovery );

        this.#events.on( `add-metadata/${ METADATA_NAME }`, this.#addService.bind( this ) );

        this.#events.on( `update-metadata/${ METADATA_NAME }`, this.#updateService.bind( this ) );

        this.#events.on( `delete-metadata/${ METADATA_NAME }`, this.#deleteService.bind( this ) );

        const services = await this.app.cluster.serviceDiscovery.getMetadata( {
            "metadataName": METADATA_NAME,
        } );

        if ( services[ METADATA_NAME ] ) {
            for ( const service of Object.values( services[ METADATA_NAME ] ) ) {
                await this.#addService( service );
            }
        }

        return result( 200 );
    }

    async stop () {
        this.#events.unlinkAll();
        this.#events = null;

        for ( const proxyId of Object.keys( this.#proxies ) ) {
            this.#deleteProxy( proxyId );
        }

        return result( 200 );
    }

    // private
    #createProxyId ( service ) {
        return sanitizeFilename( `${ service.serviceName }.${ service.appName }` );
    }

    async #addService ( service ) {
        const proxyId = this.#createProxyId( service );

        // proxy already exists
        if ( this.#nginx.proxies.has( proxyId ) ) return;

        // proxy config is not valid
        if ( !VALIDATE_PROXY( service.data ) ) {
            console.warn( `[nginx] Proxy "${ proxyId }" metadata is not valid. Errors:\n${ VALIDATE_PROXY.errors }` );

            return;
        }

        console.log( `[nginx] Add proxy: "${ proxyId }"` );

        const proxy = this.nginx.proxies.add( proxyId, service.data ),
            events = new Events().link( this.app.cluster.serviceDiscovery );

        this.#proxies[ proxyId ] = {
            proxy,
            events,
        };

        events.on( `add/${ service.appName }/${ service.serviceName }`, service => {
            this.#addUpstream( proxy, service );
        } );

        events.on( `delete/${ service.appName }/${ service.serviceName }`, service => {
            this.#deleteUpstream( proxy, service );
        } );

        const services = await this.app.cluster.serviceDiscovery.getServices( {
            "appName": service.appName,
            "serviceName": service.serviceName,
        } );

        for ( const service of services ) {
            this.#addUpstream( proxy, service );
        }
    }

    async #updateService ( service ) {
        await this.#deleteService( service );

        return this.#addService( service );
    }

    async #deleteService ( service ) {
        const proxyId = this.#createProxyId( service );

        return this.#deleteProxy( proxyId );
    }

    async #deleteProxy ( proxyId ) {
        const proxy = this.#proxies[ proxyId ];

        if ( !proxy ) return;

        console.log( `[nginx] Delete proxy: "${ proxyId }"` );

        delete this.#proxies[ proxyId ];

        proxy.events.unlinkAll();
        proxy.proxy.delete();
    }

    #addUpstream ( proxy, service ) {
        const upstream = new URL( service.uri, "tcp://" ).host;

        if ( proxy.upstreams.has( upstream ) ) return;

        console.log( `[nginx] Add upstream, proxy: "${ proxy.id }", upstream: "${ upstream }"` );

        proxy.upstreams.add( upstream );
    }

    #deleteUpstream ( proxy, service ) {
        const upstream = new URL( service.uri, "tcp://" ).host;

        if ( !proxy.upstreams.has( upstream ) ) return;

        console.log( `[nginx] Delete upstream, proxy: "${ proxy.id }", upstream: "${ upstream }"` );

        proxy.upstreams.delete( upstream );
    }
}
