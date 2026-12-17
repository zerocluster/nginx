import Events from "#core/events";

const METADATA_NAME = "proxy";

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
    // XXX validate data
    async #addService ( service ) {
        const proxyId = `${ service.appName }_${ service.serviceName }`;

        this.nginx.proxies.add( {
            [ proxyId ]: service.data,
        } );

        const proxy = this.nginx.proxies.get( proxyId ),
            events = new Events().link( this.app.cluster.serviceDiscovery );

        this.#proxies[ proxyId ] = {
            proxy,
            events,
        };

        events.on( `add/${ service.appName }/${ service.serviceName }`, service => {
            proxy.upstreams.add( new URL( service.uri, "tcp://" ).host );
        } );

        events.on( `delete/${ service.appName }/${ service.serviceName }`, service => {
            proxy.upstreams.delete( new URL( service.uri, "tcp://" ).host );
        } );

        const services = await this.app.cluster.serviceDiscovery.getServices( {
            "appName": service.appName,
            "serviceName": service.serviceName,
        } );

        for ( const service of services ) {
            proxy.upstreams.add( new URL( service.uri, "tcp://" ).host );
        }
    }

    async #updateService ( service ) {
        await this.#deleteService( service );

        return this.#addService( service );
    }

    async #deleteService ( service ) {
        const proxyId = `${ service.appName }_${ service.serviceName }`;

        return this.#deleteProxy( proxyId );
    }

    async #deleteProxy ( proxyId ) {
        const proxy = this.#proxies[ proxyId ];

        if ( !proxy ) return;

        delete this.#proxies[ proxyId ];

        proxy.events.unlinkAll();
        proxy.proxy.delete();
    }
}
