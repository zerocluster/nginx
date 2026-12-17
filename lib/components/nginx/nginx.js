import childProcess from "node:child_process";
import fs from "node:fs";
import * as certificates from "#core/certificates";
import DigitalSize from "#core/digital-size";
import ejs from "#core/ejs";
import fetch from "#core/fetch";
import { rmDirEntries } from "#core/fs";
import geoipCountry from "#core/geoip-country";
import Interval from "#core/interval";
import IpRange from "#core/ip/range";
import subnets from "#core/ip/subnets";
import LifecycleManager from "#core/threads/lifecycle-manager";
import Mutex from "#core/threads/mutex";
import { validateIpPort } from "#core/validate";
import NginxConfig from "./nginx/config.js";
import NginxProxies from "./nginx/proxies.js";
import NginxProxyServerName from "./nginx/proxy/server-name.js";
import NginxServiceDiscovery from "./nginx/service-discovery.js";

try {
    var { "default": geoipCity } = await import( "@corejslib/geopip-city" );
}
catch {}

try {
    var { "default": geoipAsn } = await import( "@corejslib/geopip-asn" );
}
catch {}

const nginxConfigTemplate = await ejs.fromFile( new URL( "resources/nginx.conf", import.meta.url ) );

export default class Nginx {
    #app;
    #config;
    #lifecycleManager;
    #dataDir;
    #cacheDir;
    #configsDir;
    #configPath;
    #setRealIpFromPath;
    #controlSocketPath;
    #controlDispatcher;
    #mutexSet = new Mutex.Set();
    #proxies;
    #nginx;
    #pendingReload = false;
    #defaultServerName;
    #compressMimeTypes;
    #trustedSubnets;
    #serviceDiscovery;

    constructor ( app, config ) {
        this.#app = app;
        this.#config = config;
        this.#dataDir = this.#app.env.dataDir + "/nginx";
        this.#cacheDir = this.#dataDir + "/cache";
        this.#configsDir = this.app.env.tmpDir + "/nginx";
        this.#configPath = this.#configsDir + "/nginx.conf";
        this.#setRealIpFromPath = this.#configsDir + "/set-real-ip-from.nginx.conf";
        this.#controlSocketPath = `${ this.#app.env.unixSocketsDir }/nginx-control.socket`;
        this.#controlDispatcher = new fetch.Dispatcher( {
            "connect": {
                "socketPath": this.#controlSocketPath,
            },
        } );

        this.#proxies = new NginxProxies( this );
        this.#serviceDiscovery = new NginxServiceDiscovery( this );

        process.on( "exit", () => this.#nginx?.kill( "SIGTERM" ) );

        subnets.on( "add", this.#onSubnetsUpdate.bind( this ) );
        subnets.on( "delete", this.#onSubnetsUpdate.bind( this ) );
        subnets.on( "update", this.#onSubnetsUpdate.bind( this ) );

        geoipCountry.on( "update", () => this.reload() );
        geoipCity?.on( "update", () => this.reload() );
        geoipAsn?.on( "update", () => this.reload() );

        this.#lifecycleManager = new LifecycleManager( {
            "onStart": this.#start.bind( this ),
            "onStop": this.#stop.bind( this ),
        } );
    }

    // properties
    get app () {
        return this.#app;
    }

    get config () {
        return this.#config;
    }

    get dataDir () {
        return this.#dataDir;
    }

    get cacheDir () {
        return this.#cacheDir;
    }

    get configsDir () {
        return this.#configsDir;
    }

    get setRealIpFromPath () {
        return this.#setRealIpFromPath;
    }

    get proxies () {
        return this.#proxies;
    }

    get listenIpV4 () {
        return !this.config.listenIpFamily || this.config.listenIpFamily === 4;
    }

    get listenIpV6 () {
        return !this.config.listenIpFamily || this.config.listenIpFamily === 6;
    }

    get quicEnabled () {
        return this.config.quicEnabled;
    }

    get defaultServerName () {
        return ( this.#defaultServerName ??= new NginxProxyServerName( this ) );
    }

    get dhParamsPath () {
        return certificates.dhParamsPath;
    }

    get compressMimeTypes () {
        this.#compressMimeTypes ??= this.config.compressMimeTypes.join( " " );

        return this.#compressMimeTypes;
    }

    get trustedSubnets () {
        if ( !this.#trustedSubnets ) {
            const config = this.#config.setRealIpFrom;

            this.#trustedSubnets = {};

            if ( config?.length ) {
                for ( const subnet of config ) {

                    // custom ip-address
                    if ( IpRange.isValid( subnet ) ) {
                        this.#trustedSubnets.custom ||= [];

                        this.#trustedSubnets.custom.push( subnet );
                    }

                    // subnet name
                    else {
                        const range = subnets.get( subnet )?.toJSON();

                        if ( !range?.length ) continue;

                        this.#trustedSubnets[ subnet ] = range;
                    }
                }
            }
        }

        return this.#trustedSubnets;
    }

    get geoip () {
        return {
            "enabled": true,
            "country": geoipCountry.dbPath,
            "city": geoipCity?.dbPath,
            "asn": geoipAsn?.dbPath,
        };
    }

    // public
    async start () {
        return this.#lifecycleManager.start();
    }

    async afterStart () {

        // start service discovery warcher
        this.#serviceDiscovery.start();

        return result( 200 );
    }

    async destroy () {
        return this.#lifecycleManager.destroy();
    }

    async test () {
        const mutex = this.#mutexSet.get( "test" );
        await mutex.lock();

        try {
            const nginx = childProcess.spawn(
                "nginx",
                [

                    //
                    "-t",
                    "-q",
                    "-c",
                    this.#configPath,
                ],
                {
                    "stdio": "inherit",
                }
            );

            const res = await new Promise( resolve => {
                nginx.on( "exit", ( code, signal ) => {
                    if ( code ) {
                        resolve( result( 500 ) );
                    }
                    else {
                        resolve( result( 200 ) );
                    }
                } );
            } );

            return res;
        }
        finally {
            mutex.unlock();
        }
    }

    async reload () {
        return this.#generateConfig();
    }

    validateIpPort ( port ) {
        if ( validateIpPort( port ) ) {
            return port;
        }
    }

    async clearCache () {
        await rmDirEntries( this.cacheDir, {
            "force": true,
            "recursive": true,
        } );

        console.info( "[nginx] Cache cleared" );
    }

    // private
    async #start () {
        await this.#generateConfig();

        const res = await this.test();
        if ( !res.ok ) return res;

        // start nginx
        this.#nginx = childProcess.spawn(
            "nginx",
            [

                //
                "-e",
                "/dev/stderr",
                "-l",
                `unix:${ this.#controlSocketPath }`,
                "-c",
                this.#configPath,
            ],
            {
                "detached": true,
                "stdio": [ "ignore", "inherit", "inherit" ],
            }
        );

        this.#nginx.once( "exit", this.#onNginxExit.bind( this ) );

        return result( 200 );
    }

    async #stop () {
        if ( this.#nginx ) {
            this.#serviceDiscovery.stop();

            // stop nginx
            this.#stopNginx();

            await new Promise( resolve => this.#nginx.once( "exit", resolve ) );
        }

        return result( 200 );
    }

    #onNginxExit ( code, signal ) {
        this.#nginx = null;

        console.log( `[nginx] Process exited, code: ${ code }` );

        this.destroy();

        process.destroy( { code } );
    }

    #stopNginx () {
        this.#nginx?.kill( "SIGTERM" );
    }

    // eslint-disable-next-line no-unused-private-class-members
    #stopNginxGraceful () {
        this.#nginx?.kill( "SIGQUIT" );
    }

    // eslint-disable-next-line no-unused-private-class-members
    #stopWorkersGraceful () {
        this.#nginx?.kill( "SIGWINCH" );
    }

    // eslint-disable-next-line no-unused-private-class-members
    #upgradeExecutable () {
        this.#nginx?.kill( "SIGUSR2" );
    }

    // eslint-disable-next-line no-unused-private-class-members
    #reopenLogFiles () {
        this.#nginx?.kill( "SIGUSR1" );
    }

    async #generateConfig () {
        const mutex = this.#mutexSet.get( "reload" );

        if ( !mutex.tryLock() ) {
            this.#pendingReload = true;

            return mutex.wait();
        }

        try {
            RELOAD: while ( true ) {
                GENERATE: while ( true ) {
                    console.log( "[nginx] Generating config" );

                    this.#pendingReload = false;

                    // remove all configs
                    await fs.promises.rm( this.configsDir, { "recursive": true, "force": true } );

                    // create http cache directory
                    await fs.promises.mkdir( this.#cacheDir, { "recursive": true } );

                    const config = new NginxConfig( this );

                    await config.generate();

                    if ( !this.#pendingReload ) break GENERATE;
                }

                // write nginx config
                await this.#writeNginxConfig();

                console.log( "[nginx] Config generated" );

                if ( this.#nginx ) {
                    const res = await fetch( "http://local/1/control/config", {
                        "method": "PATCH",
                        "dispatcher": this.#controlDispatcher,
                    } );

                    if ( res.ok ) {
                        const log = await res.json();

                        if ( log.length ) {
                            console.log( log );
                        }

                        console.info( "[nginx] Reloaded" );
                    }
                    else {
                        console.warn( "[nginx] Reload failed, ", res + "" );
                    }
                }

                if ( !this.#pendingReload ) break RELOAD;
            }
        }
        finally {
            mutex.unlock();
        }
    }

    async #writeNginxConfig () {

        // generate nginx config
        const config = await nginxConfigTemplate.render( {
            "nginx": this,
            "maxBodySize": DigitalSize.new( this.config.maxBodySize ).toNginx(),
            "cacheMaxSize": DigitalSize.new( this.config.cacheMaxSize ).toNginx(),
            "cacheMinFree": DigitalSize.new( this.config.cacheMinFree ).toNginx(),
            "cacheInactive": Interval.new( this.config.cacheInactive ).toNginx(),
            "cacheBypass": this.config.cacheBypass,
        } );

        // deploy nginx config
        await fs.promises.mkdir( this.configsDir, { "recursive": true } );
        await fs.promises.writeFile( this.#configPath, config );

        await this.#writeSetRealIpFromConfig();
    }

    async #writeSetRealIpFromConfig () {
        const ranges = this.trustedSubnets,
            setRealIpFrom = [ "# unix socket\nset_real_ip_from    unix:;\n" ];

        for ( const [ rangeName, range ] of Object.entries( ranges ).sort( ( a, b ) => a[ 0 ].localeCompare( b[ 0 ] ) ) ) {
            setRealIpFrom.push( `# ${ rangeName }\n` + range.map( cidr => `set_real_ip_from    ${ cidr };\n` ).join( "" ) );
        }

        await fs.promises.writeFile( this.#setRealIpFromPath, setRealIpFrom.join( "\n" ) );
    }

    #onSubnetsUpdate ( name ) {

        // subnet is not used in the config
        if ( !this.#config.setRealIpFrom?.includes( name ) ) return;

        this.#trustedSubnets = null;

        this.reload();
    }
}
