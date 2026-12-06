// Copyright (C) 2017-2023 Smart code 203358507

const React = require('react');
const { useGoBack } = require('stremio-router');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const { default: Icon } = require('@stremio/stremio-icons/react');
const { Button } = require('stremio/components');
const { usePartySync } = require('stremio/services/PartySync/PartySyncContext');
const { default: Avatar } = require('stremio/components/Avatar');
const { useFullscreen } = require('stremio/common/Fullscreen');
const { useHorizontalNavGamepadNavigation } = require('stremio/services/GamepadNavigation');
const SearchBar = require('./SearchBar');
const NavMenu = require('./NavMenu');
const styles = require('./styles');
const { t } = require('i18next');

const HorizontalNavBar = React.memo(({ className, route, query, title, backButton, searchBar, fullscreenButton, navMenu, hidden, originPath, onBackButtonClick, hdrInfo, ...props }) => {
    const goBack = useGoBack(originPath);
    const [fullscreen, requestFullscreen, exitFullscreen, , supported] = useFullscreen();
    const partySync = usePartySync();
    const renderNavMenuLabel = React.useCallback(({ ref, className, onClick, children, avatar, menuOpen, hidden }) => (
        <Button ref={ref} className={classnames(className, styles['menu-toggle'], styles['menu-button-container'])} onClick={onClick}>
            <Avatar src={avatar} className={styles['avatar']} small />
            {!hidden && <Icon name={'caret-down'} className={classnames(styles['icon'], { [styles['open']]: menuOpen })} />}
            {children}
        </Button>
    ), []);
    useHorizontalNavGamepadNavigation(route || className, backButton ? goBack : undefined);
    return (
        <nav {...props} className={classnames(className, styles['horizontal-nav-bar-container'])}>
            {
                backButton ?
                    <Button className={classnames(styles['button-container'], styles['back-button-container'])} tabIndex={-1} onClick={onBackButtonClick || goBack}>
                        <Icon className={styles['icon']} name={'chevron-back'} />
                    </Button>
                    :
                    <div className={styles['logo-container']}>
                        <img
                            className={styles['logo']}
                            src={require('/assets/images/stremio_symbol.png')}
                            alt={' '}
                        />
                    </div>
            }
            {
                typeof title === 'string' && title.length > 0 ?
                    <h2 className={styles['title']}>{title}</h2>
                    :
                    null
            }
            {
                searchBar && route !== 'addons' ?
                    <SearchBar className={styles['search-bar']} query={query} active={route === 'search'} />
                    :
                    null
            }
            <div className={styles['buttons-container']}>
                {
                    partySync ?
                        <Button
                            className={classnames(styles['partysync-button'], { [styles['partysync-active']]: Boolean(partySync.room) })}
                            title={partySync.room ? `PartySync Room ${partySync.room.code}` : 'PartySync Watch Party'}
                            tabIndex={-1}
                            onClick={partySync.toggleDrawer}
                        >
                            {partySync.room ? <span className={styles['partysync-dot']} /> : null}
                            <svg width={'18'} height={'18'} viewBox={'0 0 24 24'} fill={'none'} stroke={'currentColor'} strokeWidth={'2'} strokeLinecap={'round'} strokeLinejoin={'round'}>
                                <path d={'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2'} />
                                <circle cx={'9'} cy={'7'} r={'4'} />
                                <path d={'M23 21v-2a4 4 0 0 0-3-3.87'} />
                                <path d={'M16 3.13a4 4 0 0 1 0 7.75'} />
                            </svg>
                            <span className={styles['partysync-label']}>
                                {partySync.room ? `${partySync.room.code} · ${partySync.room.peers?.length || 1}` : 'Party'}
                            </span>
                        </Button>
                        :
                        null
                }
                {
                    hdrInfo && (hdrInfo.gamma === 'pq' || hdrInfo.gamma === 'hlg') ?
                        <div className={styles['hdr-indicator']} title={hdrInfo.gamma === 'pq' ? 'HDR10' : 'HLG'}>
                            <Icon className={styles['icon']} name={'hdr'} />
                        </div>
                        :
                        null
                }
                {
                    supported && fullscreenButton ?
                        <Button className={styles['button-container']} title={fullscreen ? t('EXIT_FULLSCREEN') : t('ENTER_FULLSCREEN')} tabIndex={-1} onClick={fullscreen ? exitFullscreen : requestFullscreen}>
                            <Icon className={styles['icon']} name={fullscreen ? 'minimize' : 'maximize'} />
                        </Button>
                        :
                        null
                }
                {
                    navMenu ?
                        <NavMenu renderLabel={renderNavMenuLabel} hidden={hidden} />
                        :
                        null
                }
            </div>
        </nav>
    );
});

HorizontalNavBar.displayName = 'HorizontalNavBar';

HorizontalNavBar.propTypes = {
    className: PropTypes.string,
    route: PropTypes.string,
    query: PropTypes.string,
    title: PropTypes.string,
    backButton: PropTypes.bool,
    searchBar: PropTypes.bool,
    fullscreenButton: PropTypes.bool,
    navMenu: PropTypes.bool,
    hidden: PropTypes.bool,
    originPath: PropTypes.string,
    onBackButtonClick: PropTypes.func,
    hdrInfo: PropTypes.shape({
        gamma: PropTypes.string,
    }),
};

module.exports = HorizontalNavBar;
