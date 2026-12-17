import NginxProxy from "./proxy.js";

export default class NginxProxies {
    #nginx;
    #proxies = new Map();

    constructor ( nginx ) {
        this.#nginx = nginx;
    }

    // properties
    get nginx () {
        return this.#nginx;
    }

    get hasProxies () {
        return Boolean( this.#proxies.size );
    }

    // public
    has ( id ) {
        return this.#proxies.has( id );
    }

    get ( id ) {
        return this.#proxies.get( id );
    }

    add ( proxyId, proxyOptions ) {
        let proxy = this.#proxies.get( proxyId );

        // proxy already exists
        if ( proxy ) return proxy;

        proxy = new NginxProxy( this.#nginx, proxyId, proxyOptions );

        this.#proxies.set( proxyId, proxy );

        this.#nginx.reload();

        return proxy;
    }

    delete ( proxyId ) {
        const updated = this.#delete( proxyId );

        if ( updated ) this.#nginx.reload();

        return this;
    }

    clear () {
        return this.delete( this.#proxies.keys().toArray() );
    }

    [ Symbol.iterator ] () {
        return this.#proxies.values();
    }

    // private
    #delete ( proxies ) {
        if ( !Array.isArray( proxies ) ) proxies = [ proxies ];

        let updated;

        for ( const proxyId of proxies ) {
            const proxy = this.#proxies.get( proxyId );

            if ( !proxy ) continue;

            this.#proxies.delete( proxyId );

            proxy.delete();

            updated = true;
        }

        return updated;
    }
}
